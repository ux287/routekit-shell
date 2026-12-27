import fs from "fs/promises";
import fsSync from "node:fs";
import path from "path";
import { spawnSync } from "node:child_process";
import { splitNoteFrontmatter, joinNoteFrontmatter, checkNoteFenceIntegrity, spliceNoteFrontmatter } from "../shared/frontmatter.mjs";
import { glob } from "glob";
import yaml from "js-yaml";
import { parseFrontmatter, updateField, resolveNotesDir, editNote, writeNoteRaw, ARCH_RESERVED_FIELDS } from "../dendron.mjs";
import { storyChangedSinceArch } from "../workflow/arch-verdict.mjs";
import { EXEC_START_RESET_PHASES } from "../workflow/phases.mjs";
import { normalizeTargetFiles, resolveTargets, findTargetFilesVocabularyViolation } from "../shared/normalize-target-files.mjs";
import { loadStory } from "../shared/story-loader.mjs";
import { getTelemetryCollector } from "@routekit/telemetry";
import { redactStringSecretsOnly } from "@routekit/telemetry/redact";
import { getSliceWithContext } from "../llm/slices.mjs";
import { pruneRefineBlocks } from "./planner-context.mjs";
import { extractSearchPatterns } from "./plan-ready.mjs";
import { extractCreateFileDirectives } from "./planner-utils.mjs";
import { createTargetPathsMatch } from "../shared/create-target-path-match.mjs";
import { findPatternOccurrences } from "../validation/search-replace.mjs";
import { contentEgressDecision } from "../shared/content-egress-policy.mjs";
import { readPlannerNote, buildPlannerNoteText, plannerNoteRelPath, plannerNoteSectionLabel, plannerNoteItemKey, plannerNoteIdFor, plannerNoteFenceFor } from "../shared/planner-note.mjs";
import {
  TARGET_HEADING_PREFIX, TARGET_SIGNATURE_LINE, TEST_EXEMPLAR_HEADING_PREFIX, TEST_EXEMPLAR_SIGNATURE_LINE,
  TEST_EXEMPLAR_FALLBACK_SIGNATURE_LINE, TEST_FIX_HEADING_PREFIX, REFINEMENT_HISTORY_HEADING_PREFIX,
  REFINE_ANCHOR_MARKER, OUT_OF_BAND_MARKER_PREFIX, insertBeforeArchGuidance,
} from "../shared/refine-shapes.mjs";
export {
  TARGET_HEADING_PREFIX, TARGET_SIGNATURE_LINE, TEST_EXEMPLAR_HEADING_PREFIX, TEST_EXEMPLAR_SIGNATURE_LINE,
  TEST_EXEMPLAR_FALLBACK_SIGNATURE_LINE, TEST_FIX_HEADING_PREFIX, REFINEMENT_HISTORY_HEADING_PREFIX,
  REFINE_ANCHOR_MARKER, OUT_OF_BAND_MARKER_PREFIX,
} from "../shared/refine-shapes.mjs";

/**
 * Canonical refinement-type vocabulary — the single source of truth for every schema
 * that has to agree about what `rks_refine_apply` accepts.
 *
 * backlog.fix.refine-noop-escalation-false-positive: `server.mjs` previously hand-wrote
 * this list TWICE (the zod `z.enum` and the advertised `inputSchema` literal), and both
 * copies drifted behind the emitters. `z.enum` REJECTS rather than strips, so every
 * emitted-but-unlisted type made the refine engine capable of suggesting a refinement
 * its own tool's parser threw on — the exact class already fixed once, by hand, for
 * `fix_duplicate_frontmatter`. Deriving both from this constant is what stops it
 * happening a third time.
 *
 * SUGGESTED: emitted by `runRefineTool` via `suggestions.push`. Keep in sync by
 * construction — a new emit site must add its type name to this list.
 * CALLER_INITIATED: never suggested, only passed in by a Governor or the Dispatcher.
 * They are NOT emitters, but they must stay accepted.
 */
export const SUGGESTED_REFINEMENT_TYPES = Object.freeze([
  "fix_duplicate_frontmatter",
  "add_test_requirements",
  "fix_vague_tests",
  "add_target_files",
  "upgrade_target_files_format",
  "fix_target_files",
  "fix_search_pattern",
  "disk_fetch_context",
  "add_code_snippet",
  "create_file_directive",
  "add_test_exemplar",
  "plan_staging",
  "review_plan_output",
  "add_search_pattern",
  "verify_search_patterns",
  "fix_numeric_assertion",
  "fix_test_assertion",
  "restore_approved_story",
]);

export const CALLER_INITIATED_REFINEMENT_TYPES = Object.freeze([
  "clarify_ac",
  "acknowledge_multi_file",
  "acknowledge_destructive_rewrite",
]);

export const REFINEMENT_TYPES = Object.freeze([
  ...SUGGESTED_REFINEMENT_TYPES,
  ...CALLER_INITIATED_REFINEMENT_TYPES,
]);

/**
 * Extract every PAIRED, YAML-parseable frontmatter block from a raw story file.
 *
 * backlog.fix.refine-noop-escalation-false-positive: the detector and the applier used to
 * disagree. The detector counted bare `---` lines (`match(/^---\s*$/gm).length > 2`), so a
 * markdown horizontal rule in the body — or a `---` inside a fenced code block, routine in
 * notes that embed YAML examples — was a third delimiter and raised a `critical`. The applier
 * required paired, parseable blocks and answered "no duplicate blocks found". Critical in,
 * nothing to do out: `applied` stayed empty, which mapped to `refine_apply.noop` and killed
 * the run.
 *
 * Both sides now call this, so they cannot drift apart: two literals that merely happened to
 * agree is what produced the divergence in the first place.
 *
 * @returns {{ blocks: object[], remaining: string }} parsed frontmatter objects in document
 *   order (`length > 1` means genuinely duplicated frontmatter), plus the unconsumed tail.
 */
export function extractFrontmatterBlocks(storyContent) {
  const original = String(storyContent ?? "");
  // Mask `---` lines that sit INSIDE fenced code blocks before scanning. Story notes in this
  // repo routinely document frontmatter shapes by embedding a fenced YAML example, and those
  // delimiters are documentation, not structure. The mask is length-preserving (`-` -> `#`,
  // same width) so every offset below indexes the ORIGINAL string unchanged — `remaining` must
  // stay verbatim, because the applier uses it as the story body.
  const masked = maskFencedDelimiters(original);

  const fmPattern = /^---\s*\n([\s\S]*?)\n---\s*$/m;
  const blocks = [];
  let scan = masked;
  let rest = original;
  let match;
  while ((match = fmPattern.exec(scan)) !== null) {
    try {
      const parsed = yaml.load(match[1]);
      if (parsed && typeof parsed === "object") blocks.push(parsed);
    } catch { /* skip unparseable blocks */ }
    const consumed = match.index + match[0].length;
    scan = scan.slice(consumed);
    rest = rest.slice(consumed);
  }
  return { blocks, remaining: rest };
}

/**
 * Length-preserving mask of `---` delimiter lines inside ``` fenced regions.
 * Only the dashes on an otherwise-bare delimiter line are rewritten, so offsets and every
 * other character are byte-identical to the input.
 */
function maskFencedDelimiters(text) {
  const lines = text.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence && /^---\s*$/.test(lines[i])) {
      lines[i] = lines[i].replace(/-/g, "#");
    }
  }
  return lines.join("\n");
}

/**
 * Coerce a `testRequirements` value to an array, tolerating the corrupted case where
 * it was persisted as a JSON-array STRING (root cause: `testRequirements` was missing
 * from dendron `ARRAY_FIELDS`, so a stringified array could be written to a note).
 *
 * Contract: an array passes through unchanged; a JSON-array string is parsed back to an
 * array; anything else (null / undefined / number / object / non-array-JSON string)
 * degrades to `[]`. The result is ALWAYS an array, so downstream `.filter` / `.map` /
 * `.some` can never throw "testRequirements.filter is not a function". This is the
 * shared robustness helper applied at both refine read sites (the analyze-path vague
 * check).
 */
export function coerceTestRequirements(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        /* not valid JSON — fall through to [] */
      }
    }
    return [];
  }
  return [];
}

/**
 * Frontmatter op is authoritative: true when `filePath` is an explicit op:edit target in the
 * story frontmatter. Stops refine from injecting CREATE FILE directives for edit targets, which
 * would re-stamp op:edit→op:create downstream and trigger a false incomplete_target_coverage
 * rejection (see uat-calc-0629-2).
 */
export function isFrontmatterEditTarget(frontmatterStr, filePath) {
  try {
    const tfs = (yaml.load(frontmatterStr) || {}).targetFiles;
    if (!Array.isArray(tfs)) return false;
    return tfs.some((t) => {
      if (!t || typeof t !== "object") return false;
      const p = t.path || t.file || t.name || t.target;
      if (p !== filePath) return false;
      const isCreate = t.op === "create" || t.action === "CREATE" || t.create === true;
      const isEdit = t.op === "edit" || t.action === "EDIT" || t.edit === true;
      return isEdit && !isCreate;
    });
  } catch {
    return false;
  }
}

/**
 * Maximum delta for numeric assertion mismatch detection.
 * Widened from 5 to 20: real assertion mismatches (e.g. adding 8 optional fields to a
 * component) routinely produce deltas of 6–15. Delta > 20 suggests a logic error or
 * major structural change rather than a simple count-update, so we stop patching there.
 */
const MAX_NUMERIC_ASSERTION_DELTA = 20;
const MAX_NOTE_BODY_BYTES = 8192;

// backlog.fix.refine-apply-no-growth-fixed-point (direction C + the AC-7 reconciliation).
//
// On a near-cap note, add_code_snippet cannot deliver a `### Target:` section durably: the
// cap prune in the apply path strips the whole section before the write,
// and the suggester's ONLY convergence signal was the presence of that same section — so it
// re-fired forever against a byte-flat note while `applied[]` claimed an injection each time.
//
// Direction C routes those snippets OUT OF BAND instead, leaving the body alone. That removes
// the durability violation but would also remove the only durable signal that context was ever
// supplied — which `plan-ready.mjs` (no_search_pattern_for_modify suppression) and the
// add_search_pattern deadlock-recovery branch both depend on. This marker is that signal.
//
// It is deliberately ONE SHORT LINE per file, not a section: `pruneRefineBlocks` strips
// `### Target:` sections and leaves plain lines alone, so the marker survives the prune it
// exists to outlive. Growth is bounded at one line per target file (the suggester caps at 8).
// OUT_OF_BAND_MARKER_PREFIX is imported from ../shared/refine-shapes.mjs: one literal for the writer and the digest.
const outOfBandMarkerFor = (file) => OUT_OF_BAND_MARKER_PREFIX + file + " -->";

/**
 * Parse test failure output for a numeric assertion mismatch of the form:
 *   Expected: N
 *   Received: M
 * where delta (M - N) is a positive integer in [1, MAX_NUMERIC_ASSERTION_DELTA].
 *
 * Does not fire on non-numeric failures, negative deltas, or deltas above the cap.
 *
 * @param {string} testOutput - Raw test failure output (Vitest/Jest stdout)
 * @returns {{ expected: number, received: number, delta: number }|null}
 */
export function detectNumericAssertionMismatch(testOutput) {
  if (!testOutput || typeof testOutput !== 'string') return null;
  // Match "Expected: N" / "Expected value: N" followed by "Received: M" / "Received value: M"
  const pattern = /Expected(?:\s+value)?:\s+(\d+)\s*\n\s*Received(?:\s+value)?:\s+(\d+)/gi;
  let match;
  while ((match = pattern.exec(testOutput)) !== null) {
    const expected = parseInt(match[1], 10);
    const received = parseInt(match[2], 10);
    const delta = received - expected;
    if (delta >= 1 && delta <= MAX_NUMERIC_ASSERTION_DELTA) {
      return { expected, received, delta };
    }
  }
  return null;
}

/**
 * Extract a test file path and line number from a stack frame in test failure output.
 * Matches patterns like:
 *   at Object.<anonymous> (src/foo.test.ts:42:3)
 *   at src/foo.test.ts:42:3
 *
 * @param {string} testOutput
 * @param {string} [projectRoot] - Used to relativize absolute paths
 * @returns {{ file: string, line: number }|null}
 */
export function extractTestStackFrame(testOutput, projectRoot) {
  if (!testOutput || typeof testOutput !== 'string') return null;
  // Pattern 1: "(path/to/file.test.ts:42:3)"
  const parenRe = /\(([^)]+\.(?:test|spec)\.[jt]sx?):(\d+):\d+\)/g;
  // Pattern 2: "at path/to/file.test.ts:42:3" (no parens)
  const bareRe = /\bat\s+([\w/.@:-]+\.(?:test|spec)\.[jt]sx?):(\d+):\d+/g;
  const m = parenRe.exec(testOutput) || bareRe.exec(testOutput);
  if (!m) return null;
  let filePath = m[1];
  const line = parseInt(m[2], 10);
  if (filePath.startsWith('/') && projectRoot) {
    filePath = path.relative(projectRoot, filePath);
  }
  return { file: filePath, line };
}

/**
 * Parse compile/transform errors from test failure log content.
 * Recognises esbuild [ERROR] lines and tsc error TS\d+: lines.
 *
 * @param {string} logContent - Raw test failure log text
 * @returns {{ file: string, line: number|null, message: string }[]}
 */
export function detectCompileErrors(logContent) {
  if (!logContent || typeof logContent !== 'string') return [];
  const errors = [];

  // esbuild: /path/to/file.tsx:267:6: ERROR: <message>
  const esbuildRe = /([^\s:]+\.[jt]sx?):(\d+):\d+:\s+ERROR:\s+(.+)/g;
  let m;
  while ((m = esbuildRe.exec(logContent)) !== null) {
    errors.push({ file: m[1], line: parseInt(m[2], 10), message: m[3].trim() });
  }

  // tsc: file.ts(42,8): error TS2345: <message>
  // or: error TS2345: <message>  (no location)
  const tscRe = /(?:([^\s(]+\.[jt]sx?)\((\d+),\d+\):\s+)?error\s+(TS\d+):\s+(.+)/g;
  while ((m = tscRe.exec(logContent)) !== null) {
    errors.push({
      file: m[1] || null,
      line: m[2] ? parseInt(m[2], 10) : null,
      message: `${m[3]}: ${m[4].trim()}`,
    });
  }

  return errors;
}

/**
 * Analyze a backlog story and suggest refinements based on trigger type.
 * @param {Object} params
 * @param {string} params.projectRoot - Project root directory
 * @param {string} params.problemId - Backlog item ID (e.g., backlog.foo.bar)
 * @param {string} [params.trigger] - What triggered refinement: plan_failed, exec_failed, test_failed, design
 * @param {string} [params.context] - Optional failure output or additional context
 * @param {string} [params.testOutput] - Raw test failure output (used when trigger is test_failed)
 * @param {string} [params.projectId] - Project identifier for telemetry
 */
export async function runRefineTool({ projectRoot, problemId, trigger, context, testOutput, projectId }) {
  const refineStartMs = Date.now();
  try {
    if (!projectRoot) throw new Error("projectRoot is required");
    if (!problemId) throw new Error("problemId is required");

    try {
      const collector = getTelemetryCollector();
      collector.emit("refine.start", projectId, { problemId, trigger: trigger || "manual" });
    } catch (e) { /* telemetry is best-effort */ }

    // Load story via shared loader
    let story;
    try {
      story = loadStory(projectRoot, problemId);
    } catch (err) {
      return { ok: false, error: `Story not found: ${problemId}` };
    }
    const { frontmatter: parsedData, body, rawContent: storyContent, targetFiles: normalized, path: storyPath } = story;

    // Check for duplicate frontmatter blocks. backlog.fix.refine-noop-escalation-false-positive:
    // this counted bare `---` lines, so a body horizontal rule or a fenced YAML example raised a
    // `critical` the applier then reported as "no duplicate blocks found" — a false no-op that
    // terminated the run. Now uses the applier's own test, via the shared helper.
    const hasDuplicateFrontmatter = extractFrontmatterBlocks(storyContent).blocks.length > 1;

    // Analysis results
    const analysis = {
      hasDuplicateFrontmatter: !!hasDuplicateFrontmatter,
      hasTargetFiles: false,
      targetFiles: [],
      hasCodeSnippets: false,
      codeSnippetCount: 0,
      hasAcceptanceCriteria: false,
      acceptanceCriteriaCount: 0,
      estimatedComplexity: "low",
      bodyLength: body.length,
      hasChildStories: false,
    };

    analysis.createFiles = new Set(normalized.filter(t => t.action === 'CREATE').map(t => t.path));
    analysis.hasTargetFiles = normalized.length > 0;
    analysis.targetFiles = normalized.map(t => t.path);

    // Detect legacy format (simple string array vs structured objects)
    analysis.isLegacyFormat = analysis.hasTargetFiles &&
      Array.isArray(parsedData.targetFiles) &&
      parsedData.targetFiles.length > 0 &&
      typeof parsedData.targetFiles[0] === 'string';

    // Check for testRequirements in frontmatter
    const testRequirements = coerceTestRequirements(parsedData.testRequirements || parsedData.testCases);
    const hasTestRequirements = Array.isArray(testRequirements) && testRequirements.length > 0;
    analysis.hasTestRequirements = hasTestRequirements;
    analysis.testRequirements = testRequirements;

    // Validate test requirements aren't too vague
    const vaguePatterns = [
      /^add tests?$/i,
      /^write tests?$/i,
      /^test this$/i,
      /^verify it works$/i,
      /^should work$/i,
    ];
    const vagueRequirements = testRequirements.filter(req => 
      typeof req === 'string' && vaguePatterns.some(p => p.test(req.trim()))
    );
    analysis.hasVagueTestRequirements = vagueRequirements.length > 0;
    analysis.vagueRequirements = vagueRequirements;

    // Check for code snippets (fenced code blocks)
    const codeBlocks = body.match(/```[\s\S]*?```/g) || [];
    analysis.hasCodeSnippets = codeBlocks.length > 0;
    analysis.codeSnippetCount = codeBlocks.length;

    // Validate search/replace patterns against target files
    const snippetIssues = [];
    if (analysis.hasCodeSnippets && analysis.hasTargetFiles) {
      // Extract search patterns from markdown headers like: ### file.mjs - description (search/replace)
      const searchReplacePattern = /###\s+([^\s(]+)[^(]*\(search\/replace\)\s*\n+(?:Search\s+for:\s*\n)?```[\w]*\n([\s\S]*?)```/gi;
      let srMatch;
      while ((srMatch = searchReplacePattern.exec(body)) !== null) {
        const targetFile = srMatch[1].trim();
        // Leading indentation is part of the anchor; only the trailing newline before the
        // closing fence is boundary noise.
        const searchPattern = srMatch[2].trimEnd();
        if (searchPattern.trim().length < 10) continue; // Skip tiny patterns

        // Find matching target file
        const matchedTarget = analysis.targetFiles.find(tf => tf.endsWith(targetFile) || targetFile.endsWith(path.basename(tf)));
        if (matchedTarget) {
          try {
            // backlog.fix.gate-excerpts-withhold-protected-paths: a protected target is not opened to
            // count a snippet's occurrences; no count or line number of it is reported.
            const analyzeEgress = contentEgressDecision(projectRoot, matchedTarget);
            if (!analyzeEgress.allowed) {
              snippetIssues.push({ file: matchedTarget, issue: "content_withheld", reason: analyzeEgress.reason });
              continue;
            }
            const fileContent = await fs.readFile(path.join(projectRoot, matchedTarget), "utf8");
            const occurrenceResult = findPatternOccurrences(fileContent, searchPattern);
            const occurrences = occurrenceResult.count;
            if (occurrences === 0) {
              snippetIssues.push({ file: matchedTarget, pattern: searchPattern.slice(0, 60), issue: "not_found" });
            } else if (occurrences > 1) {
              snippetIssues.push({ file: matchedTarget, pattern: searchPattern.slice(0, 60), issue: "ambiguous", count: occurrences, matchLines: occurrenceResult.lines });
            }
          } catch { /* file not found - covered by targetFiles validation */ }
        }
      }
    }
    analysis.snippetIssues = snippetIssues;

    // Check for acceptance criteria
    const acMatches = body.match(/- \[[ x]\]/g) || [];
    analysis.hasAcceptanceCriteria = acMatches.length > 0;
    analysis.acceptanceCriteriaCount = acMatches.length;

    // Check for child stories (wiki links)
    const childLinks = body.match(/\[\[backlog\.[^\]]+\]\]/g) || [];
    analysis.hasChildStories = childLinks.length > 0;

    // Classify TDD applicability based on story type
    Object.assign(analysis, classifyStoryTdd({ storyType: parsedData.storyType, problemId, body }));

    // Estimate complexity — factor in AC count, body length, AND target file count
    const targetFileCount = analysis.targetFiles?.length || 0;

    // Child stories (parsedData.parent set) are exempt from all decompose signals.
    // A child was already scoped by PO + QA during parent decomposition — refine must not
    // override that evaluation and produce grandchildren. Skip the entire complexity
    // evaluation so no path through this code produces estimatedComplexity = "high" for a child.
    const editTargets = normalized.filter(t => t.action === 'EDIT');
    const createTargets = normalized.filter(t => t.action === 'CREATE');
    const editCount = editTargets.length;
    const hasCreateAndEdit = createTargets.length > 0 && editCount > 0;
    const allEditOnly = createTargets.length === 0 && editCount > 0;

    // Concern-scoring signals — computed for ALL stories (parent or not).
    // For child stories, signals are computed but not surfaced (decomposeReasons stays []).
    // AC count and body length removed: they measure specification thoroughness, not scope.
    // A well-specified atomic story can have 5+ ACs or exceed 2500 bytes (e.g. @@SEARCH blocks).
    const signals = [];
    if (targetFileCount > 5) signals.push(`${targetFileCount} target files`);

    // op:edit-only stories have bounded scope — the files exist and ACs define a contained
    // change. The editCount > 1 threshold was designed for op:create stories where the file
    // doesn't exist yet and scope is genuinely unbounded. For op:edit-only stories raise the
    // threshold to >5 files before editCount triggers a decompose suggestion, preventing
    // spurious decomposition of routine multi-file edits (e.g. refactors touching 2-3 files).
    // op:edit-only: threshold 5 (bounded scope, files exist, ACs define contained change).
    // create+edit mix: threshold 3 (source+test is the canonical atom; decompose only when
    // genuinely bundling multiple independent concerns — editCount > 3 with mixed targets).
    const editCountThreshold = allEditOnly ? 5 : 3;
    if (editCount > editCountThreshold) signals.push(`${editCount} separate files being edited (multiple independent concerns)`);
    // hasCreateAndEdit is threshold-gated: source+test (editCount=2) is one atom, not a complexity signal.
    if (hasCreateAndEdit && editCount > 3) signals.push(`bundled create+edit targets with ${editCount} edit targets (implementation mixed with wiring)`);
    for (const target of editTargets) {
      // backlog.fix.gate-excerpts-withhold-protected-paths: a protected target is not opened to count
      // its lines, and no signal reports its length.
      if (!contentEgressDecision(projectRoot, target.path).allowed) continue;
      try {
        const absPath = path.join(projectRoot, target.path);
        if (fsSync.existsSync(absPath)) {
          const lineCount = fsSync.readFileSync(absPath, 'utf8').split('\n').length;
          if (lineCount >= 300) {
            signals.push(`large file edit: ${target.path} has ${lineCount} lines`);
            break;
          }
        }
      } catch (e) { /* file may not exist in all environments */ }
    }
    // Check op:create targets that already exist on disk — story frontmatter is wrong
    // and the planner will generate a create_file step that destroys the existing file.
    for (const target of createTargets) {
      // backlog.fix.gate-excerpts-withhold-protected-paths: a protected target is not opened to count
      // its lines, and no signal reports its length.
      if (!contentEgressDecision(projectRoot, target.path).allowed) continue;
      try {
        const absPath = path.join(projectRoot, target.path);
        if (fsSync.existsSync(absPath)) {
          const lineCount = fsSync.readFileSync(absPath, 'utf8').split('\n').length;
          if (lineCount >= 300) {
            signals.push(`op:create target already exists on disk at ${lineCount} lines — story frontmatter is wrong, planner will generate create_file and destroy the file: ${target.path}`);
          }
        }
      } catch (e) { /* ignore */ }
    }

    if (parsedData.parent) {
      // Child stories: no decompose reasons regardless of signal count.
      // A child was already scoped by PO + QA during parent decomposition.
      analysis.decomposeReasons = [];
    } else {
      analysis.decomposeReasons = signals;
      // AND gate: require 2+ independent signals to agree before flagging high complexity.
      // A single signal firing in isolation (e.g. fileCount=6 but short body, few targets)
      // is not sufficient evidence of genuine scope overload. Two signals agreeing is.
      if (signals.length >= 2) {
        analysis.estimatedComplexity = "high";
      }
    }

    if (analysis.estimatedComplexity !== "high" &&
        (analysis.acceptanceCriteriaCount > 2 || analysis.bodyLength > 1200 || targetFileCount > 3)) {
      analysis.estimatedComplexity = "medium";
    }

    // Detect truncation root cause — when context contains RAG truncation markers,
    // prefer disk-fetch context injection over story note inflation.
    const TRUNCATION_MARKER_RE = /\/\/ \.\.\. \(\d+ lines omitted\) \.\.\./;
    const hasTruncationContext = !!(context && TRUNCATION_MARKER_RE.test(context));

    // Warn when story note body exceeds 5KB — note inflation crowds out file content
    // in the planner context and makes truncation progressively worse on each retry.
    const NOTE_BODY_SIZE_WARN_BYTES = 5120;
    if (analysis.bodyLength > NOTE_BODY_SIZE_WARN_BYTES) {
      analysis.noteSizeWarning = `Story note body is ${Math.round(analysis.bodyLength / 1024)}KB — exceeds 5KB threshold; note inflation may crowd out file context in planner`;
    }

    // Build suggestions based on analysis and trigger
    const suggestions = [];
    // backlog.fix.refine-plan-staging-advisory-channel: entries here are ADVICE,
    // not work items. They are never passed to rks_refine_apply — it has no handler
    // for them, so applying one produced a guaranteed decline that surfaced as
    // refine_noop, and any Governor obeying the Build prompt's STOP rule then killed
    // a healthy run on a suggestion that was never actionable.
    const advisory = [];

    // Collect telemetry
    const collector = getTelemetryCollector();
    collector.emit("refine.analyze", projectId, {
      problemId,
      trigger: trigger || "manual",
      hasTargetFiles: analysis.hasTargetFiles,
      targetFileCount: analysis.targetFiles?.length || 0,
      suggestionCount: 0 // Will be updated after suggestions are built
    });

    // Critical: flag duplicate frontmatter before anything else
    if (analysis.hasDuplicateFrontmatter) {
      suggestions.push({
        type: "fix_duplicate_frontmatter",
        priority: "critical",
        reason: "Note has duplicate frontmatter blocks — updateField and phase advancement will malfunction",
        hint: "Merge duplicate frontmatter blocks into a single valid block",
      });
    }

    // Suggest test requirements if missing
    if (!hasTestRequirements) {
      suggestions.push({
        type: "add_test_requirements",
        priority: "high",
        reason: "No testRequirements in frontmatter - tests will lack direction",
        hint: "Add testRequirements array with specific, behavior-focused test cases",
        suggestedFormat: `testRequirements:
  - "Verify [action] returns [expected] when [condition]"
  - "Test that [error case] throws/returns [error]"
  - "Edge case: [boundary condition]"`,
      });
    }

    // Warn about vague test requirements
    if (vagueRequirements.length > 0) {
      suggestions.push({
        type: "fix_vague_tests",
        priority: "high",
        reason: `Test requirements are too vague: ${vagueRequirements.join(', ')}`,
        hint: "Replace with specific behavior assertions like 'Verify login fails with invalid password'",
        vagueItems: vagueRequirements,
      });
    }

    // Suggest targetFiles if missing
    if (!analysis.hasTargetFiles) {
      const possibleFiles = await inferTargetFiles(projectRoot, body);
      suggestions.push({
        type: "add_target_files",
        priority: "high",
        reason: "No targetFiles in frontmatter - planner needs explicit file paths",
        suggestedFiles: possibleFiles.slice(0, 5),
        frontmatterFormat: `targetFiles:\n${possibleFiles.slice(0, 3).map(f => `  - "${f}"`).join('\n')}`,
      });
    }

    // Suggest upgrading legacy targetFiles format
    if (analysis.isLegacyFormat) {
      suggestions.push({
        type: "upgrade_target_files_format",
        priority: "medium",
        reason: "targetFiles uses legacy string[] format — upgrade to structured { path, op, desc } for contract compliance",
        currentFormat: parsedData.targetFiles,
      });
    }

    // Check if targetFiles actually exist in the project.
    // Skip validation only for create targets, decided by plan_ready's ONE create rule
    // (backlog.fix.create-target-grammar-drift-refine-and-po-prompt): a frontmatter create
    // marker (op: create / create: true / action: CREATE, via normalizeTargetFiles) OR a body
    // directive extractCreateFileDirectives recognises, matched with createTargetPathsMatch.
    // Headings, bullets and colon-less comments are NOT create declarations.
    if (analysis.hasTargetFiles && analysis.targetFiles.length > 0) {
      const createFileDirectives = extractCreateFileDirectives(body);

      const missingFiles = [];
      for (const targetFile of analysis.targetFiles) {
        if (
          analysis.createFiles.has(targetFile) ||
          createFileDirectives.some((d) => createTargetPathsMatch(d, targetFile))
        ) {
          continue;
        }
        const fullPath = path.join(projectRoot, targetFile);
        try {
          await fs.stat(fullPath);
        } catch {
          missingFiles.push(targetFile);
        }
      }
      if (missingFiles.length > 0) {
        suggestions.push({
          type: "fix_target_files",
          priority: "high",
          reason: `targetFiles reference non-existent paths: ${missingFiles.join(', ')}`,
          missingFiles,
          hint: "Update targetFiles to reference existing paths, or add // CREATE FILE: <path> directive for new files",
        });
      }
    }

    // Report snippet pattern issues found during validation
    if (analysis.snippetIssues && analysis.snippetIssues.length > 0) {
      for (const issue of analysis.snippetIssues) {
        if (issue.issue === "not_found") {
          suggestions.push({
            type: "fix_search_pattern",
            priority: "high",
            reason: `Search pattern not found in ${issue.file}`,
            pattern: issue.pattern + "...",
            hint: "Read the file and copy the exact current content for the SEARCH block",
          });
        } else if (issue.issue === "ambiguous") {
          suggestions.push({
            type: "fix_search_pattern",
            priority: "high",
            reason: `Search pattern matches ${issue.count} times in ${issue.file}${issue.matchLines ? ` at lines ${issue.matchLines.join(", ")}` : ""} (ambiguous)`,
            pattern: issue.pattern + "...",
            hint: "Add more unique context (function name, nearby comments) to the SEARCH block",
          });
        }
      }
    }

    // Inject code context from ALL existing target files into the story.
    // The planner needs actual source code to generate accurate search_replace patterns.
    // Check per-file whether the story already contains a snippet for it.
    // When truncation is the detected root cause, prefer disk_fetch_context over note
    // injection — this avoids growing the story note body which worsens context crowding.
    // backlog.fix.approved-story-refine-to-planner-note: on an approved story refine records context
    // in the planner note, not the story. A current planner note's context paths count as supplied.
    const plannerNoteContext = new Set();
    const plannerNote = readPlannerNote(projectRoot, problemId, { storyFrontmatter: parsedData });
    for (const item of plannerNote.items) if (item.kind === "context") plannerNoteContext.add(item.path);
    if (analysis.hasTargetFiles) {
      for (const targetFile of analysis.targetFiles.slice(0, 8)) {
        // Skip if story already has a code snippet header for this file — or if a previous
        // call already delivered it out of band. Without the marker clause this loop has no
        // convergence signal on a near-cap note and re-suggests the same file forever.
        if (
          body.includes("### Target: " + targetFile) ||
          body.includes("### Code Snippet: " + targetFile) ||
          body.includes(outOfBandMarkerFor(targetFile)) ||
          plannerNoteContext.has(targetFile)
        ) continue;
        const fullPath = path.join(projectRoot, targetFile);
        try {
          await fs.stat(fullPath); // exists check
          // Near-cap notes take the out-of-band path too, not just truncation-triggered ones:
          // injecting a section that the cap prune is guaranteed to strip is the fixed point.
          if (hasTruncationContext || body.length > MAX_NOTE_BODY_BYTES) {
            // Truncation detected — fetch from disk as out-of-band context so story
            // note body stays stable and doesn't crowd out future file retrievals.
            suggestions.push({
              type: "disk_fetch_context",
              priority: "high",
              reason: hasTruncationContext
                ? `${targetFile} — truncation detected; fetching from disk bypasses RAG and avoids growing story note body`
                : `${targetFile} — note body is already over the ${MAX_NOTE_BODY_BYTES}-byte cap; an injected section would be pruned before the write, so fetching from disk instead`,
              file: targetFile,
            });
          } else {
            suggestions.push({
              type: "add_code_snippet",
              priority: "high",
              reason: `${targetFile} - planner needs current source code for accurate search patterns`,
              file: targetFile,
              hint: "Inject current file content so planner can generate precise edits",
            });
          }
        } catch {
          // File doesn't exist — emit create_file_directive if op:create in frontmatter
          const isCreateTarget = (normalized || []).some(t =>
            t.path === targetFile && (t.op === "create" || t.action === "CREATE" || t.create === true)
          );
          if (isCreateTarget && !body.includes("// CREATE FILE: " + targetFile)) {
            suggestions.push({
              type: "create_file_directive",
              priority: "high",
              reason: `${targetFile} — op:create target has no CREATE FILE directive; planner will skip this file`,
              file: targetFile,
              hint: "Inject CREATE FILE directive so planner generates a create_file step for this path",
            });
          }
        }
      }
    }

    // Inject test exemplar for CREATE FILE test targets.
    // When a story creates new test files, the planner needs to see real test patterns
    // (imports, describe/it structure, assertion syntax) to generate complete tests.
    // Skip when story has testStory link — tests will be built in the paired test story.
    if (analysis.hasTargetFiles && analysis.createFiles.size > 0 && !parsedData.testStory) {
      const testFilePatterns = ['.test.', '.spec.', '__tests__'];
      const editTargetDirs = analysis.targetFiles
        .filter(f => !analysis.createFiles.has(f))
        .map(f => path.dirname(f));

      for (const createFile of analysis.createFiles) {
        const isTest = testFilePatterns.some(p => createFile.includes(p)) || createFile.includes('/tests/');
        if (!isTest) continue;
        // backlog.fix.build-governor-self-heal: the suggester no longer pre-judges. It PROPOSES; the
        // apply side DECIDES.
        //
        // This used to be `body.includes("### Test Exemplar:")` — a bare header check, so ANY prior
        // exemplar permanently suppressed EVERY future suggestion. And it cannot be answered here
        // anyway: the section the apply handler writes names the exemplar it COPIES FROM, which is
        // only chosen down there. Guessing at it from up here is what produced a correction that was
        // never emitted, an apply that was never handed anything, and a retry loop that could not
        // converge no matter how many times it ran.
        //
        // If the proposal turns out to change nothing, the apply side now says so — loudly, and
        // without telling anyone to re-plan an unchanged story.

        suggestions.push({
          type: "add_test_exemplar",
          priority: "high",
          reason: `${createFile} is a CREATE FILE test target — planner needs test patterns to generate complete assertions`,
          file: createFile,
          editTargetDirs,
          hint: "Inject a similar existing test file as an exemplar for the planner",
        });
      }
    }

    // Tractability pressure (Axis B) resolves at the PLAN level, NOT by sibling stories.
    // Per the story-sizing contract (design.story-sizing-contract.md §3b), the size signals
    // collected above measure plan tractability, not value coherence — a size signal ALONE never
    // justifies sibling stories. Surface plan-level staging guidance instead of a sibling
    // decompose. Sibling stories require an INDEPENDENT-CONCERN break (Axis A), which is the PO's
    // determination (governor-po.md) and is enforced at apply-time by the independent_value_gate,
    // not by a size threshold here. (backlog.feat.reconcile-story-sizing-po-arch-planner)
    if (analysis.estimatedComplexity === "high" && !analysis.hasChildStories) {
      const stagingReason = analysis.decomposeReasons?.length > 0
        ? analysis.decomposeReasons.join('; ')
        : `Story has ${analysis.acceptanceCriteriaCount} acceptance criteria and ${Math.round(analysis.bodyLength / 1000)}KB of content`;
      // ADVISORY, not a suggestion. rks_refine_apply has no plan_staging handler, so
      // emitting it into suggestions[] made every staging-only refine end in a
      // guaranteed decline reported as refine_noop. priority is preserved because
      // refine-decompose.test.mjs pins it.
      advisory.push({
        type: "plan_staging",
        priority: "medium",
        applicable: false,
        applicableReason: "rks_refine_apply has no handler for plan_staging; applying it can only produce a decline. Act on the hint directly.",
        reason: stagingReason,
        hint: "Size / tractability pressure — land this ONE story via a multi-step plan or staged commits (refine-in-place), NOT sibling stories. Sibling stories require an independent-concern break (Axis A), not a size threshold. See design.story-sizing-contract.md.",
      });
    }

    // Trigger-specific suggestions
    if (trigger === "plan_failed" || trigger === "plan_rejected") {
      // Check for recent run logs
      const runsDir = path.join(projectRoot, ".rks", "runs");
      const recentRun = await findRecentRunForProblem(runsDir, problemId);
      if (recentRun) {
        suggestions.push({
          type: "review_plan_output",
          priority: "high",
          reason: "Plan failed - review LLM output for specific needs",
          runDir: recentRun,
          hint: "Check llm-output.json for needs_code_context requests",
        });
      }

      // Deadlock detection: snippets already injected but no SEARCH anchor available.
      // Fires when context says no_search_pattern_for_modify, ### Target: sections exist,
      // and no add_code_snippet suggestions were generated (all snippets already present).
      // The out-of-band marker counts as "context was supplied for this file". Without it this
      // recovery branch is dead on exactly the over-cap notes that need it most, since under
      // direction C those notes never receive a `### Target:` section at all.
      if (
        context && context.includes("no_search_pattern_for_modify") &&
        (body.includes("### Target: ") || body.includes(OUT_OF_BAND_MARKER_PREFIX)) &&
        !suggestions.some(s => s.type === "add_code_snippet")
      ) {
        const targetFilesWithSnippets = analysis.targetFiles.filter(
          f => body.includes("### Target: " + f) || body.includes(outOfBandMarkerFor(f))
        );
        for (const targetFile of targetFilesWithSnippets) {
          suggestions.push({
            type: "add_search_pattern",
            priority: "high",
            reason: `${targetFile} — snippets injected but no SEARCH anchor available; extracting patterns from existing snippet content`,
            file: targetFile,
            hint: "Extracts anchor patterns from injected ### Target: section and writes codeSnippets to frontmatter",
          });
        }
      }
    }

    if (trigger === "exec_failed") {
      suggestions.push({
        type: "verify_search_patterns",
        priority: "high",
        reason: "Exec failed - search patterns likely don't match current code",
        hint: "Read target files and update SEARCH blocks with exact current content",
      });
    }

    if (trigger === "test_failed" && (testOutput || context)) {
      const logContent = testOutput || context;
      let concreteTestSuggestionFired = false;
      const testFilePatterns = ['.test.', '.spec.', '/tests/', '/test/'];
      const storyTestFiles = analysis.targetFiles.filter(f =>
        testFilePatterns.some(p => f.includes(p))
      );

      // Path S: static-analysis gate rejection (backlog.fix.static-gate-rejection-refine-recovery).
      // rks_exec's static_analysis_failed result reaches this context as a line
      // `issues: <JSON array>`; each blocking critical issue (changedByThisRun not false)
      // becomes a fix_test_assertion carrying the analyzer message and sets
      // concreteTestSuggestionFired, so Paths 1 and 2 do not run. A non-blocking issue is
      // skipped and sets nothing, so the other paths and the note-only fallback still run.
      for (const m of logContent.matchAll(/^\s*issues:\s*(\[.*\])\s*$/gm)) {
        let parsed;
        try { parsed = JSON.parse(m[1]); } catch { continue; }
        if (!Array.isArray(parsed)) continue;
        for (const issue of parsed) {
          if (!issue || issue.severity !== "critical" || issue.changedByThisRun === false) continue;
          if (typeof issue.type !== "string" || typeof issue.message !== "string") continue;
          suggestions.push({
            type: "fix_test_assertion",
            priority: "high",
            reason: `Static analysis ${issue.type} at ${issue.file}:${issue.line} — ${issue.message}`,
            file: issue.file,
            line: issue.line,
          });
          concreteTestSuggestionFired = true;
        }
      }

      // Path 0: compile/transform errors (esbuild, tsc) — most actionable signal
      const compileErrors = detectCompileErrors(logContent);
      if (compileErrors.length > 0) {
        for (const err of compileErrors) {
          // Relativize absolute paths
          const relFile = err.file && err.file.startsWith('/') && projectRoot
            ? path.relative(projectRoot, err.file)
            : err.file;
          const location = relFile
            ? (err.line ? `${relFile}:${err.line}` : relFile)
            : 'unknown location';
          suggestions.push({
            type: "add_search_pattern",
            priority: "critical",
            reason: `Compile error at ${location} — planner-inferred structural change produced invalid syntax (${err.message}). Add explicit @@SEARCH/@@REPLACE blocks for this change instead of relying on LLM inference.`,
            file: relFile || undefined,
            line: err.line || undefined,
          });
        }
        concreteTestSuggestionFired = true;
      }

      // Path 1: numeric assertion mismatch — generate fix_numeric_assertion
      if (!concreteTestSuggestionFired) {
        const mismatch = detectNumericAssertionMismatch(logContent);
        if (mismatch && storyTestFiles.length > 0) {
          for (const testFile of storyTestFiles) {
            suggestions.push({
              type: "fix_numeric_assertion",
              priority: "high",
              reason: `Test asserts ${mismatch.expected}, actual is ${mismatch.received} (delta +${mismatch.delta}) — update count assertion in test file`,
              file: testFile,
              expected: mismatch.expected,
              received: mismatch.received,
              delta: mismatch.delta,
            });
          }
          concreteTestSuggestionFired = true;
        }
      }

      // Path 2: file+line stack frame — generate fix_test_assertion when no numeric match
      if (!concreteTestSuggestionFired) {
        const frame = extractTestStackFrame(logContent, projectRoot);
        if (frame) {
          // Only suggest for test files the story owns or the frame file directly
          const frameOwned = storyTestFiles.some(f =>
            f === frame.file || frame.file.endsWith(f) || f.endsWith(frame.file)
          );
          if (frameOwned || storyTestFiles.length === 0) {
            suggestions.push({
              type: "fix_test_assertion",
              priority: "high",
              reason: `Test failure at ${frame.file}:${frame.line} — assertion needs updating`,
              file: frame.file,
              line: frame.line,
            });
            concreteTestSuggestionFired = true;
          }
        }
      }

      // Emit telemetry when test_failed trigger falls through to note_only
      if (!concreteTestSuggestionFired) {
        try {
          const collector = getTelemetryCollector();
          collector.emit("refine.note_only_fallback", projectId, {
            problemId,
            trigger,
            reason: "test_failed_no_concrete_suggestion",
          });
        } catch (e) { /* telemetry is best-effort */ }
      }
    }

    // backlog.fix.restore-story-staled-by-refine: the story changed after ARCH approved it, but only
    // refine commits changed it. Putting back the approved bytes makes the approval current again.
    const restorePlan = planRestoreApprovedStory({ projectRoot, problemId });
    if (restorePlan.restorable) {
      suggestions.push({
        type: "restore_approved_story",
        priority: "critical",
        reason: `${problemId} changed after ARCH approved it, but only rks_refine_apply commits changed it ` +
          `(${restorePlan.laterCommits.length} commit(s) after ${restorePlan.commit.slice(0, 12)}). ` +
          "Restoring the approved text makes the approval current again; the refine text moves to the planner note.",
        commit: restorePlan.commit,
        laterCommits: restorePlan.laterCommits,
        hint: "Apply restore_approved_story alone, then run rks_plan_ready again",
      });
    }

    // Find related patterns (implemented stories with similar targets)
    const notesDir = path.join(projectRoot, "notes");
    const relatedPatterns = await findRelatedPatterns(notesDir, analysis.targetFiles);

    // Emit telemetry
    try {
      const collector = getTelemetryCollector();
      collector.emit("refine.analyze", projectId, {
        problemId,
        trigger: trigger || "manual",
        hasTargetFiles: analysis.hasTargetFiles,
        targetFileCount: analysis.targetFiles?.length || 0,
        suggestionCount: suggestions.length,
      });
    } catch (e) { /* telemetry is best-effort */ }

    try {
      const collector = getTelemetryCollector();
      collector.emit("refine.complete", projectId, { problemId, trigger: trigger || "manual", action: trigger || "manual", suggestionsGenerated: suggestions.length, durationMs: Date.now() - refineStartMs });
    } catch (e) { /* telemetry is best-effort */ }

    // `analysis.createFiles` is a Set internally, and JSON.stringify(new Set([...])) is
    // `{}` — ALWAYS, with three create targets exactly as with none. Over the MCP boundary
    // that made an operator read "createFiles: {}" as evidence the extractor found nothing.
    // Serialise at the return site only; the four internal call sites keep the Set.
    const serialisableAnalysis = {
      ...analysis,
      createFiles: Array.from(analysis.createFiles || []),
    };

    return {
      ok: true,
      problemId,
      trigger: trigger || "manual",
      analysis: serialisableAnalysis,
      suggestions,
      // Always present, empty or not, so a consumer never has to distinguish
      // "absent" from "none". The notice travels in-band because no prompt or
      // caller reads this channel yet.
      advisory,
      advisoryNotice:
        "advisory[] entries are ADVICE, not work items. Do NOT pass them to rks_refine_apply — it has no handler for them and will decline. Act on each entry's hint directly.",
      relatedPatterns: relatedPatterns.slice(0, 3),
      // With plan_staging moved out of suggestions[], a staging-only refine now
      // takes the false branch to rks_plan instead of rks_refine_apply. That flip
      // is the cure, not a regression — it is what stops the guaranteed decline
      // from ever being requested.
      requiredNext: suggestions.length > 0
        ? `rks_refine_apply { "projectId": "${projectId}", "problemId": "${problemId}" }`
        : `rks_plan { "projectId": "${projectId}", "problemId": "${problemId}" }`,
    };
  } catch (err) {
    try {
      const collector = getTelemetryCollector();
      collector.emit("refine.failed", projectId, { problemId, trigger: trigger || "manual", durationMs: Date.now() - refineStartMs, error: err.message || String(err) });
    } catch (e) { /* telemetry is best-effort */ }
    return { ok: false, error: err.message || String(err) };
  }
}

export async function runRksReadyTool({ projectRoot, problemId, projectId }) {
  try {
    if (!projectRoot) throw new Error("projectRoot is required");
    if (!problemId) throw new Error("problemId is required");

    // Reuse runRefineTool to get analysis/suggestions
    const res = await runRefineTool({ projectRoot, problemId, projectId });
    if (!res || !res.ok) {
      return { ok: false, phase: "draft", error: res ? res.error : "runRefineTool failed" };
    }

    const analysis = res.analysis || {};
    const issues = [];

    // Validate presence of targetFiles
    if (!analysis.hasTargetFiles || !Array.isArray(analysis.targetFiles) || analysis.targetFiles.length === 0) {
      issues.push("Missing targetFiles in frontmatter");
    }

    // Check target files exist
    const missingFiles = [];
    if (analysis.hasTargetFiles && Array.isArray(analysis.targetFiles)) {
      for (const targetFile of analysis.targetFiles) {
        try {
          await fs.stat(path.join(projectRoot, targetFile));
        } catch {
          missingFiles.push(targetFile);
        }
      }
      if (missingFiles.length > 0) {
        issues.push(`targetFiles reference non-existent paths: ${missingFiles.join(', ')}`);
      }
    }

    // Acceptance criteria
    if (!analysis.hasAcceptanceCriteria) {
      issues.push("Missing acceptance criteria");
    }

    if (issues.length > 0) {
      // Emit telemetry
      try {
        const collector = getTelemetryCollector();
        collector.emit("refine.ready", projectId, {
          problemId,
          issueCount: issues.length,
          success: false,
        });
      } catch (e) { /* telemetry is best-effort */ }
      return { ok: false, phase: "draft", issues, hint: "Fix issues and retry rks_ready" };
    }

    // Update the story phase to ready using dendron primitives
    let storyForReady;
    try {
      storyForReady = loadStory(projectRoot, problemId);
    } catch (err) {
      return { ok: false, phase: "draft", issues: [`Story not found: ${problemId}`], hint: "Ensure the note exists under notes/" };
    }
    const previousPhase = storyForReady.frontmatter.phase || null;
    const notesDir = resolveNotesDir(projectRoot);
    const storyFilename = `${problemId}.md`;

    // Update phase using dendron primitive
    await updateField(notesDir, storyFilename, "phase", "ready");

    // Emit telemetry
    try {
      const collector = getTelemetryCollector();
      collector.emit("refine.ready", projectId, {
        problemId,
        previousPhase,
        success: true,
      });
    } catch (e) { /* telemetry is best-effort */ }

    return { ok: true, phase: "ready", previousPhase };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

const STRONG_TDD_FIT = ['bugfix', 'fix', 'api', 'contract', 'validation', 'behavior'];
const MODERATE_TDD_FIT = ['feature', 'refactor'];
const POOR_TDD_FIT = ['spike', 'exploration', 'ui', 'visual', 'performance', 'infrastructure', 'llm'];

/**
 * Classify how well a story fits test-first work. The one classifier: rks_refine reports it and
 * rks_plan writes it onto the plan (backlog.fix.exec-qa-agent-unrendered-prompt-empty-artifacts).
 *
 * @param {object} story
 * @param {string} [story.storyType] - storyType frontmatter; when absent it is inferred
 * @param {string} story.problemId
 * @param {string} story.body - note body without frontmatter
 * @returns {{ storyType: string, tddApplicable: 'strong'|'moderate'|'poor', tddReason: string }}
 */
export function classifyStoryTdd({ storyType: declaredType, problemId, body }) {
  const storyType = declaredType || inferStoryType(problemId, body);
  if (STRONG_TDD_FIT.includes(storyType)) {
    return { storyType, tddApplicable: 'strong', tddReason: 'Clear input/output contract - write tests first' };
  }
  if (MODERATE_TDD_FIT.includes(storyType)) {
    return { storyType, tddApplicable: 'moderate', tddReason: 'Tests valuable but may need iteration on design first' };
  }
  if (POOR_TDD_FIT.includes(storyType)) {
    return { storyType, tddApplicable: 'poor', tddReason: 'Exploratory work - defer testing until design stabilizes' };
  }
  return { storyType, tddApplicable: 'moderate', tddReason: 'Unknown type - default to moderate TDD approach' };
}

/**
 * Infer story type from problem ID and body content
 */
function inferStoryType(problemId, body) {
  // Check problem ID patterns
  if (problemId.includes('.fix.') || problemId.includes('.bug.')) return 'bugfix';
  if (problemId.includes('.feat.')) return 'feature';
  if (problemId.includes('.refactor.')) return 'refactor';
  if (problemId.includes('.spike.') || problemId.includes('.explore.')) return 'exploration';
  if (problemId.includes('.perf.')) return 'performance';
  if (problemId.includes('.infra.')) return 'infrastructure';

  // Check body content patterns
  const bodyLower = body.toLowerCase();
  if (bodyLower.includes('bug') && bodyLower.includes('fix')) return 'bugfix';
  if (bodyLower.includes('api') && bodyLower.includes('contract')) return 'api';
  if (bodyLower.includes('validation') || bodyLower.includes('validate')) return 'validation';
  if (bodyLower.includes('refactor')) return 'refactor';
  if (bodyLower.includes('spike') || bodyLower.includes('explore')) return 'exploration';

  return 'feature'; // Default
}

/**
 * Infer likely target files from story body content
 */
async function inferTargetFiles(projectRoot, body) {
  const files = [];

  // Look for file path patterns in the body
  const pathPatterns = body.match(/(?:packages|src|scripts|tests?)\/[\w\-\/]+\.(?:mjs|js|ts|tsx|json)/g) || [];
  files.push(...pathPatterns);

  // Look for specific file mentions
  const fileRefs = body.match(/`([^`]+\.(?:mjs|js|ts|tsx|json))`/g) || [];
  files.push(...fileRefs.map(f => f.replace(/`/g, '')));

  // Deduplicate and verify existence
  const unique = [...new Set(files)];
  const verified = [];
  for (const file of unique.slice(0, 10)) {
    try {
      await fs.access(path.join(projectRoot, file));
      verified.push(file);
    } catch {
      // File doesn't exist, might be new file - still include
      if (file.includes('packages/') || file.includes('src/')) {
        verified.push(file);
      }
    }
  }

  return verified;
}

/**
 * Find the most recent run directory for a problem
 */
async function findRecentRunForProblem(runsDir, problemId) {
  try {
    const entries = await fs.readdir(runsDir);
    const slug = problemId.replace(/\./g, "-");
    const matching = entries
      .filter(e => e.includes(slug))
      .sort()
      .reverse();
    return matching[0] ? path.join(runsDir, matching[0]) : null;
  } catch {
    return null;
  }
}

/**
 * Find related implemented stories with similar target files
 */
async function findRelatedPatterns(notesDir, targetFiles) {
  try {
    const implemented = await glob("z_implemented.*.md", { cwd: notesDir });
    const related = [];

    for (const file of implemented.slice(0, 20)) {
      const content = await fs.readFile(path.join(notesDir, file), "utf8");
      for (const target of targetFiles) {
        if (content.includes(target)) {
          related.push(file.replace(".md", ""));
          break;
        }
      }
    }

    return related;
  } catch {
    return [];
  }
}

/**
 * Extract 2-4 anchor patterns from code content suitable for SEARCH blocks.
 * Looks for function signatures, export statements, and class declarations.
 * @param {string} codeContent - The source code to extract anchors from
 * @returns {string[]} Array of anchor pattern strings
 */
function extractAnchorPatterns(codeContent) {
  const anchors = [];
  const lines = codeContent.split("\n");
  const patterns = [
    /^export\s+async\s+function\s+\w+/,
    /^export\s+function\s+\w+/,
    /^export\s+class\s+\w+/,
    /^export\s+const\s+\w+/,
    /^export\s+default\s+/,
    /^async\s+function\s+\w+/,
    /^function\s+\w+/,
    /^class\s+\w+/,
  ];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && patterns.some(p => p.test(trimmed))) {
      anchors.push(trimmed);
      if (anchors.length >= 4) break;
    }
  }
  return anchors;
}

/**
 * Markdown code fence used by every section this module WRITES.
 *
 * backlog.fix.disk-fetch-test-helpers-drift-from-source: exported because tests
 * were re-typing it, so a change here would have left them measuring a framing
 * the writer no longer emits — silently, with every assertion still green.
 *
 * This is the EMISSION fence only. The fence PARSERS elsewhere in this file are a
 * separate concern and deliberately untouched.
 */
export const FENCE = "```";

const LANG_BY_EXT = { mjs: "javascript", js: "javascript", ts: "typescript", tsx: "tsx", json: "json", yaml: "yaml", yml: "yaml" };

/** The language tag the writer puts on a file's opening fence. */
export function fenceLangFor(filePath) {
  const ext = path.extname(filePath).slice(1) || "javascript";
  return LANG_BY_EXT[ext] || ext;
}

/**
 * The `### Target:` section the add_code_snippet writer appends.
 *
 * ONE definition, shared by the writer and by the tests that measure it.
 * `targetSectionFor(file, "")` is exactly the non-payload cost of the section —
 * which is what the projective headroom guard adds to the body length, so the
 * guard and its witnesses cannot disagree about what framing costs.
 */
export function targetSectionFor(filePath, payload) {
  return "\n\n" + TARGET_HEADING_PREFIX + filePath + "\n\n" + TARGET_SIGNATURE_LINE + "\n\n"
    + FENCE + fenceLangFor(filePath) + "\n" + payload + "\n" + FENCE + "\n";
}

/**
 * The ok:false result for a note write whose bytes failed checkNoteFenceIntegrity. Nothing has
 * been written when this is returned. Mirrors the prune refusal's telemetry.
 * backlog.fix.refine-apply-merges-frontmatter-fence-into-first-heading
 */
function refuseCorruptNoteWrite(projectId, problemId, appliedCount, reason) {
  try {
    getTelemetryCollector().emit("refine.apply", projectId, {
      problemId, appliedCount, success: false, reason: "note_frontmatter_integrity_failed",
    });
  } catch (e) { /* telemetry is best-effort */ }
  return {
    ok: false,
    status: "note_frontmatter_integrity_failed",
    reason,
    message:
      `The note about to be written failed its frontmatter integrity check (${reason}), so nothing ` +
      "was written and the note on disk is unchanged.",
  };
}

/**
 * Parse a note's FIRST frontmatter block.
 * Returns { hasBlock: false, data: {} } for a note with no frontmatter, { hasBlock: true, data }
 * for a readable block, and null when the note starts with `---` (after an optional byte order
 * mark) but the block cannot be split or is not a key/value object. A repeated key makes
 * yaml.load throw, so it is null too.
 * backlog.fix.refine-apply-stamps-arch-approved
 */
function readFirstFrontmatter(text) {
  if (!text.replace(/^﻿/, "").startsWith("---")) return { hasBlock: false, data: {} };
  const { frontmatter } = splitNoteFrontmatter(text);
  const data = frontmatter === null ? null : parseFrontmatterMapping(frontmatter);
  return data ? { hasBlock: true, data } : null;
}

/** Parse raw frontmatter YAML; null unless it is a key/value object. */
function parseFrontmatterMapping(frontmatter) {
  try {
    const data = yaml.load(frontmatter);
    const isMapping = data !== null && typeof data === "object" && !Array.isArray(data) && !(data instanceof Date);
    return isMapping ? data : null;
  } catch {
    return null;
  }
}

/**
 * The ok:false result when refine apply did not write the note. fix_numeric_assertion may already
 * have edited a test file, so the result lists those edits instead of claiming nothing changed.
 * backlog.fix.refine-apply-stamps-arch-approved
 */
function refuseNoteWrite(projectId, problemId, applied, fields, reason) {
  try {
    getTelemetryCollector().emit("refine.apply", projectId, {
      problemId, appliedCount: applied.length, success: false, reason,
    });
  } catch (e) { /* telemetry is best-effort */ }
  const testFileEdits = applied
    .filter((a) => a?.type === "fix_numeric_assertion" && String(a?.result || "").startsWith("patched"))
    .map((a) => a.result);
  return { ok: false, problemId, ...fields, ...(testFileEdits.length > 0 ? { testFileEdits } : {}) };
}

function refuseUnreadableNote(projectId, problemId, applied) {
  return refuseNoteWrite(projectId, problemId, applied, {
    status: "note_frontmatter_unreadable",
    message:
      "The note's frontmatter could not be read, so the note was not written. " +
      "Repair its first frontmatter block, then apply again.",
  }, "note_frontmatter_unreadable");
}

/**
 * Does an approved story, as it is about to be written, still match what ARCH approved?
 * Only a clear `changed: false` counts as a match; a throw or any other answer does not.
 */
function matchesArchApproval(content, problemId) {
  try {
    return storyChangedSinceArch(parseFrontmatter(content), problemId)?.changed === false;
  } catch {
    return false;
  }
}

/**
 * Choose the test exemplar add_test_exemplar copies: the best token-matching test file, or a
 * framework fallback template when no test file matches. Shared by the story writer and the
 * planner-note writer so both pick the same exemplar. Throws on a read error; callers record it.
 * backlog.fix.approved-story-refine-to-planner-note
 */
async function selectTestExemplar(projectRoot, editTargetDirs) {
  // Search broadly across common test extensions (.mjs, .ts, .tsx, .js)
  const allTestFiles = await Promise.all([
    glob("tests/unit/*.test.mjs", { cwd: projectRoot }),
    glob("tests/unit/*.test.ts", { cwd: projectRoot }),
    glob("tests/unit/*.test.tsx", { cwd: projectRoot }),
    glob("tests/unit/*.test.js", { cwd: projectRoot }),
    glob("src/**/*.test.ts", { cwd: projectRoot }),
    glob("src/**/*.spec.ts", { cwd: projectRoot }),
  ]);
  const testFiles = [...new Set(allTestFiles.flat())];
  // backlog.fix.refine-test-exemplar-selects-unrelated-file-with-secret-literal: a target-dir
  // segment counts only as WHOLE tokens of the test's basename. A raw substring test let `rag`
  // match sto*rag*e, and the size bonus then picked an arbitrary file when nothing matched.
  const tokensOf = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let best = null;
  let bestScore = 0;
  for (const tf of testFiles) {
    // backlog.fix.gate-excerpts-withhold-protected-paths: a protected test path is never an exemplar
    // candidate, so it is neither stat'ed nor read, and nothing of it reaches a note.
    if (!contentEgressDecision(projectRoot, tf).allowed) continue;
    const baseTokens = new Set(tokensOf(path.basename(tf)));
    let matches = 0;
    for (const dir of editTargetDirs || []) {
      // Extract meaningful segments from dir (e.g., "server" from "packages/mcp-rks/src/server")
      const segments = dir.split("/").filter(s => s && s !== "src" && s !== "packages");
      for (const seg of segments) {
        const segTokens = tokensOf(seg);
        if (segTokens.length > 0 && segTokens.every((t) => baseTokens.has(t))) matches += 1;
      }
    }
    if (matches === 0) continue; // no token match: never a candidate, whatever its size
    let score = matches * 2;
    // Prefer medium-sized files (not too big, not too small) — a tie-breaker among matches only
    try {
      const stat = await fs.stat(path.join(projectRoot, tf));
      if (stat.size > 500 && stat.size < 8000) score += 1;
    } catch { /* skip */ }
    if (score > bestScore) { bestScore = score; best = tf; }
  }
  if (best) {
    const content = await fs.readFile(path.join(projectRoot, best), "utf8");
    const lines = content.split("\n");
    const MAX_EXEMPLAR_LINES = 80;
    const rawExemplar = lines.length <= MAX_EXEMPLAR_LINES
      ? content
      : lines.slice(0, MAX_EXEMPLAR_LINES).join("\n") + "\n// ... (" + (lines.length - MAX_EXEMPLAR_LINES) + " lines truncated)";
    // Never write a secret-shaped literal into a note. Whether anything was redacted is decided
    // by comparing the text, not by the redactor having run (it also rewrites benign code).
    const exemplar = redactStringSecretsOnly(rawExemplar);
    const redactedNote = exemplar !== rawExemplar ? " (secret-shaped values redacted)" : "";
    const ext = path.extname(best).slice(1) || "javascript";
    const langMap = { mjs: "javascript", js: "javascript", ts: "typescript", tsx: "tsx" };
    return { kind: "file", best, exemplar, redactedNote, lang: langMap[ext] || ext };
  }
  // No token-matching test file — a minimal framework-specific fallback template.
  // This is the only no-match behaviour; an arbitrary unrelated test is never copied.
  let framework = "vitest";
  try {
    const pkgJson = JSON.parse(await fs.readFile(path.join(projectRoot, "package.json"), "utf8"));
    const allDeps = { ...pkgJson.dependencies, ...pkgJson.devDependencies };
    if (allDeps["jest"] || allDeps["@jest/globals"]) framework = "jest";
    else if (allDeps["vitest"]) framework = "vitest";
  } catch { /* default to vitest */ }
  const fallbackTemplates = {
    vitest: `import { describe, it, expect } from 'vitest';

describe('TODO: replace with subject under test', () => {
  it('TODO: replace with test description', () => {
    // Arrange
    const input = undefined; // TODO: set up test input

    // Act
    const result = input; // TODO: call the function under test

    // Assert
    expect(result).toBeDefined(); // TODO: replace with real assertion
  });
});`,
    jest: `const { describe, it, expect } = require('@jest/globals');

describe('TODO: replace with subject under test', () => {
  it('TODO: replace with test description', () => {
    // Arrange
    const input = undefined; // TODO: set up test input

    // Act
    const result = input; // TODO: call the function under test

    // Assert
    expect(result).toBeDefined(); // TODO: replace with real assertion
  });
});`,
  };
  const template = fallbackTemplates[framework] || fallbackTemplates.vitest;
  return { kind: "fallback", framework, template, lang: framework === "jest" ? "javascript" : "typescript" };
}

/**
 * fix_numeric_assertion: patch the count assertion in a test file in place. Returns the ledger
 * entry and, when the file was patched, the history line. Shared by the story writer and the
 * planner-note writer (it never touches a note).
 */
async function patchNumericAssertion(projectRoot, data) {
  const type = "fix_numeric_assertion";
  const testFile = data?.file;
  const expected = data?.expected;
  const received = data?.received;
  if (!testFile || expected === undefined || received === undefined) {
    return { entry: { type, result: "skipped — missing file, expected, or received field", inapplicable: true, cause: "absent_payload" } };
  }
  // backlog.fix.gate-excerpts-withhold-protected-paths: a protected file is neither read nor patched.
  const numericEgress = contentEgressDecision(projectRoot, testFile);
  if (!numericEgress.allowed) {
    return { entry: { type, result: `content withheld: ${testFile} is a protected path (${numericEgress.reason})`, inapplicable: true, cause: "content_withheld", file: testFile } };
  }
  const absPath = path.join(projectRoot, testFile);
  let testContent;
  try {
    testContent = await fs.readFile(absPath, "utf8");
  } catch {
    return { entry: { type, result: `skipped — test file not found: ${testFile}`, inapplicable: true, cause: "unusable_payload" } };
  }
  // Replace the first occurrence of the literal expected value in an assertion context.
  // Patterns: .toBe(N) / .toEqual(N) / toHaveLength(N) / (N) in assertion position.
  const assertionRe = new RegExp(`(\\bto(?:Be|Equal|HaveLength|HaveBeenCalledTimes)\\s*\\()\\s*${expected}\\s*(\\))`, 'g');
  if (!assertionRe.test(testContent)) {
    return { entry: { type, result: `skipped — assertion pattern toBe/toEqual/toHaveLength(${expected}) not found in ${testFile}` } };
  }
  assertionRe.lastIndex = 0;
  const patchedContent = testContent.replace(assertionRe, `$1${received}$2`);
  try {
    await fs.writeFile(absPath, patchedContent, "utf8");
    return {
      entry: { type, result: `patched assertion in ${testFile}: ${expected} → ${received}` },
      historyLine: `- Fixed numeric assertion in ${testFile}: ${expected} → ${received}`,
    };
  } catch (e) {
    return { entry: { type, result: `failed to write ${testFile}: ${e.message}`, inapplicable: true, cause: "io_error" } };
  }
}

/**
 * backlog.fix.approved-story-refine-to-planner-note: the refinement types that change what ARCH
 * reviewed. On a story whose approval is current they are refused, never written anywhere.
 * fix_search_pattern is refused unless it is a pure anchor (SEARCH equals REPLACE).
 */
export const PLANNER_NOTE_REFUSED_TYPES = Object.freeze([
  "fix_search_pattern",
  "create_file_directive",
  "add_target_files",
  "fix_target_files",
  "upgrade_target_files_format",
  "clarify_ac",
  "add_test_requirements",
  "fix_vague_tests",
  "fix_duplicate_frontmatter",
]);

export const NEEDS_PO_ARCH_REASON = "changes reviewed intent; amend the story through PO, then run /arch";

/**
 * Is this story's ARCH approval current as it was read? Only a gated, unchanged approval counts:
 * an approval with no subject or no fingerprint version is not gated, and refine still writes such
 * a story as before. A throw counts as not current.
 */
function approvalIsCurrent(storyContent, asReadData, problemId) {
  if (asReadData?.arch_verdict !== "approved") return false;
  try {
    const r = storyChangedSinceArch(parseFrontmatter(storyContent), problemId);
    return r?.gated === true && r?.changed === false;
  } catch {
    return false;
  }
}

function isPureAnchorFix(data) {
  return typeof data?.search === "string" && data.search !== "" && data.replace === data.search;
}

// ── restore_approved_story (backlog.fix.restore-story-staled-by-refine) ──────────────────────────
//
// A story that refine wrote into after ARCH approved it is stale (story_changed_since_arch), even
// though its intent never changed. When git history still holds the approved bytes (commit C) and
// every later commit of the story came from rks_refine_apply, restore puts C's bytes back and moves
// the text the refine commits added into the planner note. Anything else is refused: nothing is
// guessed.

/**
 * The tool= value of the Rks-Provenance trailer on a commit made by the rks_refine_apply handler.
 * server.mjs sets the provenance tool from the MCP request name. The test
 * tests/integration/refine-restore-approved-story.test.mjs reads this value from a real
 * rks_refine_apply commit and checks that restore accepts exactly it.
 */
export const REFINE_APPLY_PROVENANCE_TOOL = "rks_refine_apply";

const RESTORE_GIT_TIMEOUT_MS = 15_000;
const RESTORE_MAX_COMMITS = 500;

/** Run one read-only git call in projectRoot. Returns stdout, or null when git fails. */
function restoreGit(projectRoot, args, { buffer = false } = {}) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  const r = spawnSync("git", args, {
    cwd: projectRoot,
    env,
    encoding: buffer ? "buffer" : "utf8",
    timeout: RESTORE_GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/**
 * Does `ancestor` lie on the history of `rev`? `git merge-base --is-ancestor` answers with its exit
 * code, so restoreGit (null on any non-zero exit) cannot be used. Exit 0 returns true, exit 1 returns
 * false, and anything else (spawn error, timeout, other status) returns null: unreadable.
 */
function restoreIsAncestor(projectRoot, ancestor, rev) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  const r = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, rev], {
    cwd: projectRoot,
    env,
    encoding: "utf8",
    timeout: RESTORE_GIT_TIMEOUT_MS,
  });
  if (r.error) return null;
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return null;
}

/** The tool= value of every Rks-Provenance trailer line in a commit message. */
function provenanceToolsOf(message) {
  const tools = [];
  for (const m of String(message ?? "").matchAll(/^Rks-Provenance: .*?\btool=(\S+)/gm)) tools.push(m[1]);
  return tools;
}

/**
 * Can this story be put back to the bytes ARCH approved? Never writes.
 *
 * Returns { restorable: true, commit, laterCommits, approvedBytes, currentBytes, storyRel } or
 * { restorable: false, refuse: "inapplicable" | "needs_po_arch", cause, message }.
 * "inapplicable": there is nothing to restore (no gated approval, or the approval is current).
 * "needs_po_arch": the story is stale and restore cannot prove that only refine changed it.
 */
export function planRestoreApprovedStory({ projectRoot, problemId }) {
  const storyRel = `notes/${problemId}.md`;
  const no = (refuse, cause, message) => ({ restorable: false, refuse, cause, message });
  let currentBytes;
  try {
    currentBytes = fsSync.readFileSync(path.join(projectRoot, storyRel));
  } catch {
    return no("inapplicable", "story_unreadable", `${storyRel} could not be read.`);
  }
  let sinceArch;
  let currentData;
  try {
    const parsed = parseFrontmatter(currentBytes.toString("utf8"));
    currentData = parsed?.data || {};
    sinceArch = storyChangedSinceArch(parsed, problemId);
  } catch {
    return no("inapplicable", "story_unreadable", `${storyRel} frontmatter could not be read.`);
  }
  if (!sinceArch?.gated) return no("inapplicable", "not_approved", `${problemId} has no gated ARCH approval to restore.`);
  if (!sinceArch.changed) return no("inapplicable", "not_stale", `${problemId} has not changed since ARCH approved it.`);
  if (sinceArch.failedClosed) {
    return no("needs_po_arch", "approval_not_comparable", sinceArch.message || `${problemId} cannot be compared with its approval.`);
  }
  const archSubject = currentData.arch_subject;

  // The story on disk must be what HEAD holds. An uncommitted edit has no commit to vouch for it.
  const headBytes = restoreGit(projectRoot, ["show", `HEAD:./${storyRel}`], { buffer: true });
  if (!headBytes || !Buffer.from(headBytes).equals(currentBytes)) {
    return no("needs_po_arch", "uncommitted_story_change",
      `${storyRel} differs from HEAD (or HEAD cannot be read), so its change is not covered by a refine commit.`);
  }

  // Newest first. Find C: the newest commit whose story bytes carry this same approval and still
  // match it (their digest equals arch_subject).
  const log = restoreGit(projectRoot, ["log", `--max-count=${RESTORE_MAX_COMMITS}`, "--format=%H", "--", storyRel]);
  if (log === null) return no("needs_po_arch", "history_unreadable", `The git history of ${storyRel} could not be read.`);
  const commits = log.split("\n").map((s) => s.trim()).filter(Boolean);
  let index = -1;
  let approvedBytes = null;
  for (let i = 0; i < commits.length; i += 1) {
    const bytes = restoreGit(projectRoot, ["show", `${commits[i]}:./${storyRel}`], { buffer: true });
    if (!bytes) continue;
    const buf = Buffer.from(bytes);
    let data;
    try { data = parseFrontmatter(buf.toString("utf8"))?.data || {}; } catch { continue; }
    if (data.arch_subject !== archSubject) continue;
    if (!approvalIsCurrent(buf.toString("utf8"), data, problemId)) continue;
    index = i;
    approvedBytes = buf;
    break;
  }
  if (index === -1) {
    return no("needs_po_arch", "no_approved_commit",
      `No commit of ${storyRel} holds the text ARCH approved (digest ${archSubject}), so there is nothing to restore.`);
  }

  // Every commit after C that touched the story must come from rks_refine_apply. "After C" is the
  // history range C..HEAD, not the entries listed before C above: that log is in date order, so a
  // side-branch commit dated before C but merged after it would sit behind C there. --full-history
  // follows every parent of a merge, so a merge cannot hide its side branch's commits.
  const rangeLog = restoreGit(projectRoot, ["log", "--full-history", "--format=%H", `${commits[index]}..HEAD`, "--", storyRel]);
  if (rangeLog === null) return no("needs_po_arch", "history_unreadable", `The git history of ${storyRel} could not be read.`);
  // A merge whose story blob equals that of a parent descending from C brought in no story content of
  // its own (the commits that did are in C..HEAD, listed and checked on their own), so it is skipped.
  // Every non-merge commit, and any other merge, is checked.
  const laterCommits = [];
  for (const sha of rangeLog.split("\n").map((s) => s.trim()).filter(Boolean)) {
    const parentsLine = restoreGit(projectRoot, ["rev-list", "--parents", "-n", "1", sha]);
    if (parentsLine === null) return no("needs_po_arch", "history_unreadable", `The git history of ${storyRel} could not be read.`);
    const parents = parentsLine.trim().split(/\s+/).slice(1);
    if (parents.length > 1) {
      const blobAt = (rev) => {
        const out = restoreGit(projectRoot, ["rev-parse", "--verify", "--quiet", `${rev}:./${storyRel}`]);
        return out === null ? null : out.trim() || null;
      };
      const mergeBlob = blobAt(sha);
      // Skip the merge only when its story matches a parent that descends from C: then the content
      // came from inside C..HEAD and the commits that brought it are checked on their own. A match
      // with a parent outside that range (forked before C), or no match at all, keeps the merge.
      if (mergeBlob !== null) {
        let fromCheckedRange = false;
        for (const p of parents) {
          if (blobAt(p) !== mergeBlob) continue;
          const descends = restoreIsAncestor(projectRoot, commits[index], p);
          if (descends === null) return no("needs_po_arch", "history_unreadable", `The git history of ${storyRel} could not be read.`);
          if (descends) { fromCheckedRange = true; break; }
        }
        if (fromCheckedRange) continue;
      }
    }
    laterCommits.push(sha);
  }
  const foreign = [];
  for (const sha of laterCommits) {
    const message = restoreGit(projectRoot, ["log", "-1", "--format=%B", sha]);
    const tools = message === null ? [] : provenanceToolsOf(message);
    if (tools.length === 0 || tools.some((t) => t !== REFINE_APPLY_PROVENANCE_TOOL)) foreign.push(sha);
  }
  if (foreign.length > 0) {
    return no("needs_po_arch", "later_commit_not_refine",
      `${foreign.length} commit(s) changed ${storyRel} after the approved commit ${commits[index].slice(0, 12)} ` +
      `without an Rks-Provenance trailer naming tool=${REFINE_APPLY_PROVENANCE_TOOL}: ${foreign.map((s) => s.slice(0, 12)).join(", ")}.`);
  }
  return { restorable: true, commit: commits[index], laterCommits, approvedBytes, currentBytes, storyRel };
}

/**
 * The lines the refine commits added to the story: the "+" lines of `git diff C HEAD`, one entry
 * per diff hunk. Returns null when git cannot produce the diff.
 */
function addedTextSince(projectRoot, commit, storyRel) {
  const diff = restoreGit(projectRoot, [
    "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", commit, "HEAD", "--", storyRel,
  ]);
  if (diff === null) return null;
  const hunks = [];
  let current = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) {
      current = [];
      hunks.push(current);
      continue;
    }
    if (!current) continue; // file header lines
    if (line.startsWith("+")) current.push(line.slice(1));
  }
  return hunks.filter((h) => h.length > 0).map((h) => h.join("\n"));
}

/**
 * The anchors the refine commits added, as planner-note anchor items. A SEARCH block in the
 * added text becomes an anchor for each approved op:edit target whose file holds it byte for
 * byte. plan_ready and the planner read these items, so a restore keeps the anchors refine
 * found. Anything else in the added text is kept only as a record.
 */
function anchorItemsFromHunks(projectRoot, approvedData, hunks) {
  const targets = normalizeTargetFiles(approvedData.targetFiles).filter((t) => t.action !== "CREATE");
  const sources = new Map();
  for (const t of targets) {
    // backlog.fix.gate-excerpts-withhold-protected-paths: a protected target is not opened, so no
    // anchor item is written for it and whether a SEARCH text is in it is not reported.
    if (!contentEgressDecision(projectRoot, t.path).allowed) continue;
    try { sources.set(t.path, fsSync.readFileSync(path.join(projectRoot, t.path), "utf8")); } catch { /* missing file: no anchor */ }
  }
  const items = [];
  for (const hunk of hunks) {
    for (const pattern of extractSearchPatterns(hunk)) {
      for (const [file, source] of sources) {
        if (pattern !== "" && source.includes(pattern)) items.push({ kind: "anchor", path: file, content: pattern });
      }
    }
  }
  return items;
}

/**
 * The planner note text after a restore: the current planner note (when it is current for the
 * restored approval) or a fresh one, plus the anchors the refine commits added (as items, through
 * the planner-note writer), plus one section holding all the text the refine commits added. That
 * text sits in plain fences, not rks- item fences: it is kept as a record.
 */
function restoredPlannerNoteText({ projectRoot, problemId, approvedData, commit, laterCommits, hunks, sectionLabel, now = new Date() }) {
  const current = readPlannerNote(projectRoot, problemId, { storyFrontmatter: approvedData });
  const anchorItems = anchorItemsFromHunks(projectRoot, approvedData, hunks);
  const built = buildPlannerNoteText({
    storyId: problemId,
    archSubject: approvedData.arch_subject,
    current,
    items: anchorItems,
    sectionLabel,
    now,
  });
  let base;
  if (built.text !== null && built.added.length > 0) {
    base = built.text;
  } else if (current.exists && !current.stale && typeof current.text === "string") {
    base = current.text;
  } else {
    const fm = yaml.dump({
      id: plannerNoteIdFor(problemId),
      title: `Planner note for ${problemId}`,
      desc: "Build-only refine data for an approved story. Not a story.",
      forStory: problemId,
      archSubject: approvedData.arch_subject,
    }, { lineWidth: -1, quotingType: '"', forceQuotes: true }).trim();
    base = joinNoteFrontmatter(fm,
      `\n\nrks_refine_apply writes this note after ARCH approved ${problemId}, so the story itself never changes. ` +
      "The planner, plan_ready and plan review read it while archSubject matches the story's arch_subject.\n");
  }
  const blocks = hunks.length > 0
    ? hunks.map((h) => { const fence = plannerNoteFenceFor(h); return `${fence}text\n${h}\n${fence}`; }).join("\n\n")
    : "(the refine commits added no lines; they only removed or changed text that the restore put back)";
  const section =
    `## Restored refine text ${now.toISOString()} ${sectionLabel || "session=none"}\n\n` +
    `restore_approved_story put ${problemId} back to the text ARCH approved (commit ${commit}). ` +
    `The refine commits after it (${laterCommits.join(", ")}) had added the text below to the story. ` +
    "It is kept here as a record. Anchors found in it are recorded above as anchor items.\n\n" + blocks + "\n";
  return { text: base.trimEnd() + "\n\n" + section, anchorsRecorded: built.added.length };
}

function refuseRestore(projectId, problemId, plan) {
  try {
    getTelemetryCollector().emit("refine.apply", projectId, {
      problemId, appliedCount: 0, success: false, reason: plan.refuse === "needs_po_arch" ? "needs_po_arch" : "refine_inapplicable",
    });
  } catch { /* telemetry is best-effort */ }
  if (plan.refuse === "needs_po_arch") {
    return {
      ok: false,
      status: "needs_po_arch",
      problemId,
      refused: ["restore_approved_story"],
      cause: plan.cause,
      reason: NEEDS_PO_ARCH_REASON,
      message: `${plan.message} Nothing was written (not the story, not the planner note). Amend the story through PO, then run /arch.`,
    };
  }
  return {
    ok: false,
    status: "refine_inapplicable",
    problemId,
    applied: [{ type: "restore_approved_story", result: `skipped — ${plan.message}`, inapplicable: true, cause: plan.cause }],
    historyAppended: false,
    reason: `restore_approved_story changed nothing: ${plan.message}`,
  };
}

/**
 * Apply restore_approved_story. Writes the approved story bytes and the planner note; the
 * rks_refine_apply handler commits both paths in one commit.
 */
async function applyRestoreApprovedStory({ projectRoot, problemId, projectId, originalBytes, sectionLabel }) {
  const plan = planRestoreApprovedStory({ projectRoot, problemId });
  if (!plan.restorable) return refuseRestore(projectId, problemId, plan);
  if (!plan.currentBytes.equals(originalBytes)) {
    return refuseRestore(projectId, problemId, {
      refuse: "needs_po_arch", cause: "note_changed_during_apply",
      message: `${plan.storyRel} changed while restore_approved_story was running.`,
    });
  }
  const hunks = addedTextSince(projectRoot, plan.commit, plan.storyRel);
  if (hunks === null) {
    return refuseRestore(projectId, problemId, {
      refuse: "needs_po_arch", cause: "history_unreadable",
      message: `The refine text of ${plan.storyRel} could not be read from git.`,
    });
  }
  const approvedData = parseFrontmatter(plan.approvedBytes.toString("utf8"))?.data || {};
  const { text: plannerText, anchorsRecorded } = restoredPlannerNoteText({
    projectRoot, problemId, approvedData, commit: plan.commit, laterCommits: plan.laterCommits, hunks, sectionLabel,
  });

  const storyFile = path.join(projectRoot, plan.storyRel);
  const plannerRel = plannerNoteRelPath(problemId);
  const plannerFile = path.join(projectRoot, plannerRel);
  let plannerBefore = null;
  try { plannerBefore = await fs.readFile(plannerFile); } catch { /* new note */ }
  try {
    await fs.writeFile(plannerFile, plannerText, "utf8");
    await fs.writeFile(storyFile, plan.approvedBytes);
  } catch (err) {
    // Put both files back as they were.
    try { await fs.writeFile(storyFile, originalBytes); } catch { /* reported below */ }
    try {
      if (plannerBefore) await fs.writeFile(plannerFile, plannerBefore);
      else await fs.rm(plannerFile, { force: true });
    } catch { /* reported below */ }
    return {
      ok: false,
      status: "note_write_failed",
      problemId,
      error: err?.message || String(err),
      message: "Writing the restored story or the planner note failed. Both files were put back as they were, as far as possible.",
    };
  }

  try {
    getTelemetryCollector().emit("refine.apply", projectId, { problemId, appliedCount: 1, success: true, restoredApprovedStory: true });
  } catch { /* telemetry is best-effort */ }
  return {
    ok: true,
    problemId,
    applied: [{
      type: "restore_approved_story",
      result: `restored ${plan.storyRel} to the ARCH-approved text of commit ${plan.commit.slice(0, 12)}; ` +
        `moved ${hunks.length} block(s) of refine text to ${plannerRel}, ${anchorsRecorded} of them as anchor item(s)`,
    }],
    historyAppended: false,
    storyRestored: true,
    restoredFrom: plan.commit,
    laterCommits: plan.laterCommits,
    phase: approvedData.phase ?? null,
    plannerNotePath: plannerRel,
    plannerNoteWritten: true,
    plannerNoteAnchorsRecorded: anchorsRecorded,
    requiredNext: `rks_plan_ready { "projectId": "${projectId}", "problemId": "${problemId}" }`,
  };
}

/**
 * Apply refinements to the planner note of a story whose approval is current. The story's content
 * never changes; a story at planned, executing or executed has only its phase set back to arch-approved.
 * A call with any refused type writes nothing at all (no planner note, no test file).
 */
// Private key: the planner-note items a ledger entry produced. Removed before the result is returned.
const ITEMS = Symbol("plannerNoteItems");

// backlog.fix.refine-apply-test-fix-target-scope: a path as a repo-relative, forward-slash string, or
// null when it can never be in scope. Normalization only makes matching exact, never wider: a leading
// ./ is stripped, backslashes become /, and an absolute path is taken relative to projectRoot. An
// empty path, a path with a .. segment and a path outside projectRoot return null.
function targetScopePath(file, projectRoot) {
  if (typeof file !== "string" || file === "") return null;
  let p = file.split("\\").join("/");
  if (p.split("/").includes("..")) return null;
  if (path.isAbsolute(p)) {
    if (typeof projectRoot !== "string" || projectRoot === "") return null;
    const rel = path.relative(projectRoot, p);
    if (rel === "" || path.isAbsolute(rel)) return null;
    p = rel.split(path.sep).join("/");
    if (p.split("/").includes("..")) return null;
  }
  while (p.startsWith("./")) p = p.slice(2);
  return p === "" ? null : p;
}

/**
 * backlog.fix.refine-apply-test-fix-target-scope: true only when `file` names a frontmatter targetFiles
 * path. The one membership predicate both fix_test_assertion write sites use. testFiles membership
 * alone never admits a file: targetFiles is the write scope.
 */
export function fileInTargetFiles(targetFiles, file, projectRoot) {
  const wanted = targetScopePath(file, projectRoot);
  if (wanted === null) return false;
  return normalizeTargetFiles(targetFiles).some((t) => targetScopePath(t.path, projectRoot) === wanted);
}

// The refusal entry for a fix_test_assertion whose file is outside the story's targetFiles.
function testFixOutOfScopeEntry(type, file) {
  return {
    type,
    result: "skipped — " + file + " is not a frontmatter targetFiles path, so refine will not steer a test fix at it. " +
      "Amend the story's targetFiles to list it (PO, then QA and ARCH) before applying this fix.",
    inapplicable: true,
    cause: "file_not_in_target_files",
    file,
    recovery: "amend_target_files",
  };
}

async function applyToPlannerNote({ projectRoot, problemId, refinements, projectId, originalBytes, asRead, sectionLabel }) {
  const notesDir = path.join(projectRoot, "notes");
  const storyPath = path.join(notesDir, problemId + ".md");
  const merged = refinements.map((r) => {
    const { type, data: rawData, ...topLevel } = r || {};
    return { type, data: { ...topLevel, ...rawData } };
  });

  // 1. Refuse intent changes before anything runs.
  const refused = [];
  for (const { type, data } of merged) {
    if (!PLANNER_NOTE_REFUSED_TYPES.includes(type)) continue;
    if (type === "fix_search_pattern" && isPureAnchorFix(data)) continue;
    if (!refused.includes(type)) refused.push(type);
  }
  if (refused.length > 0) {
    try {
      getTelemetryCollector().emit("refine.apply", projectId, {
        problemId, appliedCount: 0, success: false, reason: "needs_po_arch",
      });
    } catch { /* telemetry is best-effort */ }
    return {
      ok: false,
      status: "needs_po_arch",
      problemId,
      refused,
      reason: NEEDS_PO_ARCH_REASON,
      message:
        `${problemId} is approved by ARCH and the approval is current. These refinement types change what ARCH reviewed, ` +
        `so nothing was written (not the story, not the planner note): ${refused.join(", ")}. ` +
        "Amend the story through PO, then run /arch.",
    };
  }

  const storyData = asRead.data || {};
  const targets = normalizeTargetFiles(storyData.targetFiles);
  const isTarget = (file) => targets.some((t) => t.path === file);
  // backlog.fix.refine-apply-test-fix-target-scope: the fix_test_assertion scope check (one predicate).
  const inTestFixScope = (file) => fileInTargetFiles(storyData.targetFiles, file, projectRoot);
  const readSource = async (file) => {
    try { return await fs.readFile(path.join(projectRoot, file), "utf8"); } catch { return null; }
  };

  // 2. Allowed types: collect planner-note items. Nothing is written yet.
  const applied = [];
  const items = [];
  const outOfBandContextItems = [];
  // backlog.fix.planner-note-outdated-anchor-replaceable: the files an add_search_pattern or
  // verify_search_patterns call recorded a verified anchor for, with their text now. Their recorded
  // anchors that are no longer in the file are replaced.
  const replaceAnchorsIn = new Map();
  for (const { type, data } of merged) {
    if (type === "fix_numeric_assertion") continue; // run below, after the item pass
    if (type === "add_search_pattern" || type === "verify_search_patterns" || type === "fix_search_pattern") {
      const file = data?.file;
      if (!file) {
        applied.push({ type, result: "skipped — no file specified", inapplicable: true, cause: "absent_payload" });
        continue;
      }
      if (!isTarget(file)) {
        applied.push({ type, result: "skipped — " + file + " is not a frontmatter targetFiles path; anchors are written only for declared targets", inapplicable: true, cause: "file_not_in_target_files", file });
        continue;
      }
      // backlog.fix.gate-excerpts-withhold-protected-paths: anchors are extracted from, and verified
      // against, the file's text; a protected path's text is read for neither.
      const anchorEgress = contentEgressDecision(projectRoot, file);
      if (!anchorEgress.allowed) {
        applied.push({ type, result: `content withheld: ${file} is a protected path (${anchorEgress.reason})`, inapplicable: true, cause: "content_withheld", file });
        continue;
      }
      const source = await readSource(file);
      let anchors = [];
      if (type === "fix_search_pattern") anchors = [data.search];
      else if (Array.isArray(data?.anchors) && data.anchors.length > 0) anchors = data.anchors;
      else if (source !== null) {
        const exportLine = source.split("\n").map((l) => l.trim()).find((l) =>
          /^export\s+(?:async\s+function|function|class|const|default)\b/.test(l));
        if (exportLine) anchors = [exportLine];
      }
      if (anchors.length === 0) {
        applied.push({ type, result: "no extractable anchors found in " + file, manual: true, hint: "Pass anchors copied verbatim from the file" });
        continue;
      }
      const verified = [];
      for (const anchor of anchors) {
        if (typeof anchor === "string" && anchor !== "" && source !== null && source.includes(anchor)) verified.push(anchor);
        else applied.push({ type, result: "skipped — anchor does not occur verbatim in " + file + " on disk: " + String(anchor), inapplicable: true, cause: "anchor_not_in_file", file, anchor });
      }
      const anchorItems = verified.map((anchor) => ({ kind: "anchor", path: file, content: anchor }));
      items.push(...anchorItems);
      if (verified.length > 0 && type !== "fix_search_pattern") replaceAnchorsIn.set(file, source);
      if (verified.length > 0) applied.push({ type, result: `recorded ${verified.length} anchor(s) for ${file} in the planner note`, anchors: verified, [ITEMS]: anchorItems });
      continue;
    }
    if (type === "add_test_exemplar") {
      try {
        const chosen = await selectTestExemplar(projectRoot, data?.editTargetDirs || []);
        const label = chosen.kind === "file" ? chosen.best : `framework fallback (${chosen.framework})`;
        const item = { kind: "exemplar", path: label, content: chosen.kind === "file" ? chosen.exemplar : chosen.template };
        items.push(item);
        applied.push({ type, result: `recorded test exemplar ${label} in the planner note` + (chosen.redactedNote || ""), [ITEMS]: [item] });
      } catch (e) {
        applied.push({ type, result: "exemplar search failed: " + e.message });
      }
      continue;
    }
    if (type === "fix_test_assertion") {
      const file = data?.file;
      if (!file) {
        applied.push({ type, result: "skipped — no file specified", inapplicable: true, cause: "absent_payload" });
        continue;
      }
      if (!inTestFixScope(file)) {
        applied.push(testFixOutOfScopeEntry(type, file));
        continue;
      }
      const where = data?.line ? `Line ${data.line}: ` : "";
      const item = { kind: "test-fix", path: file, content: where + (data?.reason || "Test assertion needs updating.") };
      items.push(item);
      applied.push({ type, result: `recorded a test fix note for ${file}${data?.line ? ":" + data.line : ""} in the planner note`, [ITEMS]: [item] });
      continue;
    }
    if (type === "add_code_snippet" || type === "disk_fetch_context") {
      const file = data?.file;
      if (!file) {
        applied.push({ type, result: "skipped — no file specified", inapplicable: true, cause: "absent_payload" });
        continue;
      }
      // backlog.fix.gate-excerpts-withhold-protected-paths: no context of a protected path is recorded,
      // fetched or returned out of band.
      const contextEgress = contentEgressDecision(projectRoot, file);
      if (!contextEgress.allowed) {
        applied.push({ type, result: `content withheld: ${file} is a protected path (${contextEgress.reason})`, inapplicable: true, cause: "content_withheld", file });
        continue;
      }
      const content = await readSource(file);
      if (content === null) {
        applied.push({ type, result: `failed to read ${file}`, inapplicable: true, cause: "io_error" });
        continue;
      }
      // Only the path is recorded. The planner reads the file live when it plans.
      const item = { kind: "context", path: file, content: file };
      items.push(item);
      if (type === "disk_fetch_context") outOfBandContextItems.push({ file, content });
      applied.push({ type, result: `recorded context path ${file} in the planner note (the planner reads the file live)`, ...(type === "disk_fetch_context" ? { diskFetch: true } : {}), [ITEMS]: [item] });
      continue;
    }
    if (type === "acknowledge_multi_file") {
      const item = { kind: "multi-file-ack", path: problemId, content: "multiFileAcknowledged: true" };
      items.push(item);
      applied.push({ type, result: "recorded multi-file acknowledgment in the planner note", [ITEMS]: [item] });
      continue;
    }
    if (type === "acknowledge_destructive_rewrite") {
      let files = Array.isArray(data?.files) ? data.files.filter((f) => typeof f === "string") : [];
      if (files.length === 0) files = targets.filter((t) => t.op === "edit" || t.action === "EDIT").map((t) => t.path);
      const rewriteItems = files.map((file) => ({ kind: "destructive-rewrite", path: file, content: file }));
      items.push(...rewriteItems);
      if (rewriteItems.length === 0) {
        applied.push({ type, result: "skipped — no file to authorize (no files given and no op:edit target)", inapplicable: true, cause: "absent_payload" });
        continue;
      }
      applied.push({ type, result: `recorded destructive rewrite for ${files.length} file(s) in the planner note`, [ITEMS]: rewriteItems });
      continue;
    }
    const reason = REFINEMENT_TYPES.includes(type)
      ? "skipped — refinement has no planner-note handler"
      : `skipped — unrecognized refinement type "${type}"`;
    applied.push({ type, result: reason, inapplicable: true, cause: REFINEMENT_TYPES.includes(type) ? "absent_payload" : "unrecognized_type" });
  }

  // 3. fix_numeric_assertion still edits the test file. It is the only side effect outside the note.
  for (const { type, data } of merged) {
    if (type !== "fix_numeric_assertion") continue;
    applied.push((await patchNumericAssertion(projectRoot, data)).entry);
  }
  const hadDiskSideEffect = applied.some((a) => a?.type === "fix_numeric_assertion" && String(a?.result || "").startsWith("patched"));
  const hadManualRequest = applied.some((a) => a?.manual === true);

  // 4. The planner note as it would be after this call.
  const current = readPlannerNote(projectRoot, problemId, { notesDir, storyFrontmatter: storyData });
  const { text: nextText, added, removed } = buildPlannerNoteText({
    storyId: problemId,
    archSubject: storyData.arch_subject,
    current,
    items,
    sectionLabel,
    replaceAnchorsIn,
  });
  const plannerNoteChanged = (added.length > 0 || removed.length > 0) && nextText !== current.text;
  const addedKeys = new Set(added.map(plannerNoteItemKey));
  for (const entry of applied) {
    const own = entry?.[ITEMS];
    if (!own) continue;
    delete entry[ITEMS];
    const replaced = removed.filter((r) => own.some((i) => i.kind === "anchor" && i.path === r.path));
    if (replaced.length > 0) entry.replacedAnchors = replaced.map((r) => r.content);
    if (!own.some((i) => addedKeys.has(plannerNoteItemKey(i))) && replaced.length === 0) {
      entry.result = `skipped (already in the planner note) — ${own.map((i) => `${i.kind}: ${i.path}`).join(", ")}`;
    }
  }

  if (!plannerNoteChanged && !hadDiskSideEffect && !hadManualRequest) {
    const allInapplicable = applied.length > 0 && applied.every((a) => a?.inapplicable === true);
    const status = allInapplicable ? "refine_inapplicable" : "refine_noop";
    const causes = allInapplicable ? [...new Set(applied.map((a) => a?.cause).filter(Boolean))] : [];
    const skipped = applied.filter((a) => a?.inapplicable === true || String(a?.result || "").startsWith("skipped"));
    try {
      getTelemetryCollector().emit("refine.apply", projectId, { problemId, appliedCount: applied.length, success: false, reason: status });
    } catch { /* telemetry is best-effort */ }
    return {
      ok: false,
      status,
      problemId,
      applied,
      historyAppended: false,
      plannerNotePath: plannerNoteRelPath(problemId),
      reason: allInapplicable
        ? `refine_apply changed nothing because every refinement handed in was unactionable — cause${causes.length > 1 ? "s" : ""}: ${causes.join(", ")}. ` +
          "Fix the named cause in the refinement payload and apply again, or proceed with the run."
        : "refine_apply changed NOTHING — the planner note came out byte-identical and the story is unchanged. " +
          "Re-planning would produce the identical plan. Read `escalation.skipped` for the per-refinement cause.",
      escalation: {
        kind: status,
        skipped: skipped.map((a) => ({ type: a.type, result: a.result })),
        nextTool: "rks_refine_apply",
        guidance: allInapplicable
          ? "Every refinement was unactionable. Fix the named cause in the payload and apply again, or continue the run."
          : "Do NOT re-plan the story unchanged. Each entry in `skipped` names why that refinement did nothing.",
      },
    };
  }

  // 5. Never write when the story changed during this apply.
  let bytesNow = null;
  try { bytesNow = await fs.readFile(storyPath); } catch { /* vanished or unreadable */ }
  if (!bytesNow || !originalBytes.equals(bytesNow)) {
    return refuseNoteWrite(projectId, problemId, applied, {
      status: "note_changed_during_apply",
      message: "The story changed, or could not be read again, while refinements were being applied, so the planner note was not written.",
    }, "note_changed_during_apply");
  }

  // 6. Write only the planner note.
  const plannerNoteFile = current.path;
  let plannerNoteWritten = false;
  let previous = null;
  // Puts the planner note back as it was before this call. True when that is confirmed on disk.
  const restorePlannerNote = async () => {
    try {
      if (previous) {
        await fs.writeFile(plannerNoteFile, previous);
        return previous.equals(await fs.readFile(plannerNoteFile));
      }
      await fs.rm(plannerNoteFile, { force: true });
      return !fsSync.existsSync(plannerNoteFile);
    } catch {
      return false;
    }
  };
  if (plannerNoteChanged) {
    try { previous = await fs.readFile(plannerNoteFile); } catch { /* new note */ }
    try {
      await fs.writeFile(plannerNoteFile, nextText, "utf8");
      plannerNoteWritten = true;
    } catch (err) {
      const noteRestored = await restorePlannerNote();
      return refuseNoteWrite(projectId, problemId, applied, {
        error: err?.message || String(err),
        noteRestored,
        plannerNotePath: plannerNoteRelPath(problemId),
        message: noteRestored
          ? "Writing the planner note failed. Its previous text was put back. The story was not changed."
          : "Writing the planner note failed, and its previous text could not be confirmed on disk. The story was not changed.",
      }, "note_write_failed");
    }
  }
  for (const entry of applied) {
    if (entry && entry.diskFetch) {
      entry.noteBodyChanged = false;
      entry.result += " — story note body unchanged";
    }
  }

  // 7. backlog.fix.refine-keeps-approved-story-plannable: a story at planned, executing or executed goes
  // back to arch-approved (the reset_to_arch_approved recovery edge), so rks_plan admits it again. Only
  // `phase` and `updated` change; the ARCH subject digest does not cover either, so the approval holds.
  // A story at any other phase keeps its exact bytes.
  const phaseBefore = storyData.phase ?? null;
  let storyWritten = false;
  let phaseResetSkipped = null;
  if (EXEC_START_RESET_PHASES.includes(phaseBefore)) {
    const phaseResetText = spliceNoteFrontmatter(originalBytes.toString("utf8"), { phase: "arch-approved", updated: Date.now() });
    if (phaseResetText === null) {
      phaseResetSkipped = `The story is at ${JSON.stringify(phaseBefore)}, but its frontmatter block could not be found to set the phase to "arch-approved", so the story was not written. rks_plan will not admit it at this phase.`;
    } else {
      try {
        await fs.writeFile(storyPath, phaseResetText, "utf8");
        storyWritten = true;
      } catch (err) {
        let storyRestored = false;
        try {
          await fs.writeFile(storyPath, originalBytes);
          storyRestored = originalBytes.equals(await fs.readFile(storyPath));
        } catch { /* reported as noteRestored: false */ }
        const plannerRestored = plannerNoteWritten ? await restorePlannerNote() : true;
        return refuseNoteWrite(projectId, problemId, applied, {
          error: err?.message || String(err),
          noteRestored: storyRestored && plannerRestored,
          plannerNotePath: plannerNoteRelPath(problemId),
          message: storyRestored && plannerRestored
            ? "Setting the story's phase to arch-approved failed. The story and the planner note were put back as they were."
            : "Setting the story's phase to arch-approved failed, and the story or the planner note could not be confirmed back as it was. Check both notes.",
        }, "note_write_failed");
      }
    }
  }

  // The response reports the phase read back from disk, never the one meant to be written.
  let phase = null;
  let phaseChanged = null;
  let phaseError = null;
  try {
    const readBack = readFirstFrontmatter(await fs.readFile(storyPath, "utf8"));
    if (!readBack) throw new Error("its frontmatter could not be parsed");
    phase = readBack.data.phase ?? null;
    phaseChanged = JSON.stringify(phase) !== JSON.stringify(phaseBefore);
    const intended = storyWritten ? "arch-approved" : phaseBefore;
    if (JSON.stringify(phase) !== JSON.stringify(intended)) {
      phaseError = `The story on disk has phase ${JSON.stringify(phase)}, but ${JSON.stringify(intended)} was expected.`;
    }
  } catch (err) {
    phaseError = `The story's phase could not be read back: ${err?.message || String(err)}`;
  }
  if (phaseResetSkipped) phaseError = phaseError ? `${phaseResetSkipped} ${phaseError}` : phaseResetSkipped;

  try {
    getTelemetryCollector().emit("refine.apply", projectId, { problemId, appliedCount: applied.length, success: true, plannerNote: true });
  } catch { /* telemetry is best-effort */ }

  const isTextList = Array.isArray(storyData.targetFiles) && storyData.targetFiles.length > 0 && typeof storyData.targetFiles[0] === "string";
  return {
    ok: true,
    problemId,
    applied,
    historyAppended: false,
    storyUnchanged: !storyWritten,
    phase,
    phaseChanged,
    ...(phaseError ? { phaseError } : {}),
    plannerNotePath: plannerNoteRelPath(problemId),
    plannerNoteWritten,
    plannerNoteItemsAdded: added.map((i) => ({ kind: i.kind, path: i.path })),
    ...(removed.length > 0 ? { plannerNoteAnchorsReplaced: removed.map((i) => ({ kind: i.kind, path: i.path, content: i.content })) } : {}),
    ...(current.exists && current.stale ? { plannerNoteReplacedStale: current.staleReason || true } : {}),
    ...(isTextList ? { targetFilesUpgradeSkipped: "arch_approved" } : {}),
    ...(outOfBandContextItems.length > 0 ? { outOfBandContext: outOfBandContextItems } : {}),
    requiredNext: `rks_plan { "projectId": "${projectId}", "problemId": "${problemId}" }`,
  };
}

/**
 * Apply refinements to a backlog story
 */
export async function runRefineApplyTool({ projectRoot, problemId, refinements, projectId = "unknown", sectionLabel = null }) {
  try {
    if (!projectRoot) throw new Error("projectRoot is required");
    if (!problemId) throw new Error("problemId is required");
    if (!refinements || !Array.isArray(refinements) || refinements.length === 0) {
      throw new Error("refinements array is required");
    }

    const notesDir = path.join(projectRoot, "notes");
    const storyFilename = problemId + ".md";
    const storyPath = path.join(notesDir, storyFilename);

    // Kept as bytes: compared again just before the write, and put back if the write fails.
    let originalBytes;
    try {
      originalBytes = await fs.readFile(storyPath);
    } catch (err) {
      if (err.code === "ENOENT") {
        return { ok: false, error: "Story not found: " + storyFilename };
      }
      throw err;
    }
    const storyContent = originalBytes.toString("utf8");

    // backlog.fix.refine-apply-stamps-arch-approved: the phase and approval fields AS READ, before
    // any refinement runs. An unreadable first block is refused here, before anything is written.
    const asRead = readFirstFrontmatter(storyContent);
    if (!asRead) return refuseUnreadableNote(projectId, problemId, []);

    // backlog.fix.restore-story-staled-by-refine: restore_approved_story runs alone. It is the one
    // refinement that writes the planner note on an approved story that changed since ARCH.
    if (refinements.some((r) => r?.type === "restore_approved_story")) {
      if (refinements.some((r) => r?.type !== "restore_approved_story")) {
        return {
          ok: false,
          status: "refine_inapplicable",
          problemId,
          applied: [],
          historyAppended: false,
          reason: "restore_approved_story must be applied alone. Nothing was written. Apply it by itself, then call rks_refine again for other refinements.",
        };
      }
      return await applyRestoreApprovedStory({
        projectRoot, problemId, projectId, originalBytes,
        sectionLabel: sectionLabel || plannerNoteSectionLabel(),
      });
    }

    // backlog.fix.approved-story-refine-to-planner-note: once ARCH approval is current, refine writes
    // ONLY notes/<storyId>.planner-note.md and refuses intent changes. The story's content never changes
    // (backlog.fix.refine-keeps-approved-story-plannable: only its phase may go back to arch-approved).
    if (approvalIsCurrent(storyContent, asRead.data, problemId)) {
      return await applyToPlannerNote({
        projectRoot, problemId, refinements, projectId, originalBytes, asRead,
        sectionLabel: sectionLabel || plannerNoteSectionLabel(),
      });
    }

    // Same regex and same slice as before — byte-identical output, now reached through the ONE
    // shared pair so the two write sites below cannot drift from it again. The read's SEMANTICS
    // are deliberately unchanged: the size-cap boundary fixtures pad against this exact shape.
    const split = splitNoteFrontmatter(storyContent);
    let frontmatter = split.frontmatter ?? "";
    let body = split.body;
    // Captured for evidence-bound reporting below — the "unchanged" claim is derived from
    // comparing this against the body actually written, never asserted.
    const bodyAtRead = body;

    const applied = [];
    const historyLines = [];

    // backlog.fix.targetfiles-op-silently-rewritten-to-edit: refuse an add_target_files merge
    // whose incoming OR stored entries carry an op/action outside the admitted vocabulary,
    // BEFORE the refinement loop runs, so no earlier refinement in the same call can have
    // written anything. Checked on the raw entries: normalizeTargetFiles (non-throwing, for
    // readers) would coerce the offending value and hide it.
    if (refinements.some(r => r && r.type === "add_target_files")) {
      let storedFm;
      try { storedFm = yaml.load(frontmatter) || {}; } catch { storedFm = {}; }
      const storedViolation = findTargetFilesVocabularyViolation(storedFm.targetFiles, { label: "Stored targetFiles" });
      if (storedViolation) {
        return { ok: false, error: storedViolation.message, refused: "add_target_files", violation: storedViolation };
      }
      for (const r of refinements) {
        if (!r || r.type !== "add_target_files") continue;
        const { type: _t, data: rd, ...top } = r;
        const d = { ...top, ...rd };
        const incomingViolation = findTargetFilesVocabularyViolation(d?.files || d?.suggestedFiles || [], { label: "Incoming add_target_files" });
        if (incomingViolation) {
          return { ok: false, error: incomingViolation.message, refused: "add_target_files", violation: incomingViolation };
        }
      }
    }

    // backlog.fix.build-governor-self-heal: capture the note BEFORE the refinement loop, so we can
    // tell whether the refinements actually DID anything.
    //
    // Captured HERE, not later: everything below the loop mutates the note for reasons that have
    // nothing to do with the refinements — the legacy-targetFiles auto-upgrade rewrites frontmatter,
    // the size-cap prune rewrites the body, and the writeback stamps `phase` and `updated =
    // Date.now()` on EVERY call. Compare against any of those and every call reads as "changed", the
    // no-op is never detected, and the escalation below is dead code. Compare from inside the loop
    // and a targetFiles-only refinement reads as unchanged and FALSELY escalates a successful apply.
    const bodyBeforeRefinements = body;
    const frontmatterBeforeRefinements = frontmatter;
    // Declared here rather than at the disk_fetch_context loop below: add_code_snippet also
    // routes out of band on a near-cap note, and that runs earlier than the loop did.
    const outOfBandContextItems = [];

    // backlog.fix.hardcap-prune-destroys-authored-anchors: populated by the size-cap block below
    // when the body exceeds the cap. Declared here so it is in scope at the return site far below.
    let noteSizeOverflow = null;
    // The phase the write below intends to leave on disk; null when the note has none.
    let intendedPhase = null;
    // backlog.fix.refine-prune-destroys-authored-create-blocks — AC6/AC7 state, set by the
    // cap-prune block below. `prunePreservedEverything` gates the reassurance message;
    // `pruneDestroyedAuthoredContent` escalates the call to a failure.
    let pruneDestroyedAuthoredContent = false;
    let prunePreservedEverything = true;
    let prunelossReport = null;

    for (const refinement of refinements) {
      const { type, data: rawData, ...topLevel } = refinement;
      // Merge: handler code can use data.X — top-level fields (from suggestions) are also accessible.
      // backlog.fix.refine-noop-escalation-false-positive: this merge was DEAD CODE through MCP until
      // refineApplySchema stopped stripping unknown keys — zod deleted `topLevel` one frame earlier.
      const data = { ...topLevel, ...rawData };
      // Ledger watermark: every refinement handed in must leave a record. Captured per-iteration and
      // compared at the bottom of the loop, so records stay in INPUT ORDER with no pre-seeding —
      // tests/unit/refine-snippet-function-aware.test.mjs indexes `result.applied?.[0]` positionally.
      const appliedCountBefore = applied.length;

      if (type === "fix_duplicate_frontmatter") {
        // Detect and merge duplicate frontmatter blocks — shared helper, same test the
        // analyze-side detector uses, so the two cannot disagree.
        const { blocks, remaining } = extractFrontmatterBlocks(storyContent);
        if (blocks.length > 1) {
          // Merge all blocks — later blocks win on conflicts (caller's intent)
          const merged = Object.assign({}, ...blocks);
          frontmatter = yaml.dump(merged, { lineWidth: -1 }).trim();
          // Body is whatever remains after stripping all frontmatter blocks
          body = remaining.trim() ? "\n" + remaining.trim() : body;
          applied.push({ type, result: `merged ${blocks.length} frontmatter blocks into one` });
          historyLines.push(`- Merged ${blocks.length} duplicate frontmatter blocks`);
        } else {
          applied.push({ type, result: "no duplicate blocks found" });
        }
      }

      if (type === "add_target_files") {
        const files = data?.files || data?.suggestedFiles || [];
        if (files.length > 0) {
          // Parse frontmatter, normalize existing + new, merge, serialize back
          let fmObj;
          try { fmObj = yaml.load(frontmatter) || {}; } catch { return refuseUnreadableNote(projectId, problemId, applied); }
          // Re-checked here as well as up front: an earlier refinement in this call (e.g.
          // fix_duplicate_frontmatter) can change the stored entries. The throw is caught by the
          // tool's catch-all and returned as ok:false; the note is written only after the loop.
          for (const [raw, label] of [[fmObj.targetFiles, "Stored targetFiles"], [files, "Incoming add_target_files"]]) {
            const v = findTargetFilesVocabularyViolation(raw, { label });
            if (v) throw new Error(v.message);
          }
          const existing = normalizeTargetFiles(fmObj.targetFiles);
          const incoming = normalizeTargetFiles(files);
          // Merge: deduplicate by path, incoming wins
          const byPath = new Map(existing.map(t => [t.path, t]));
          for (const t of incoming) byPath.set(t.path, t);
          const toStored = (t) => {
            const obj = { path: t.path, op: t.action?.toLowerCase() || 'edit' };
            if (t.desc) obj.desc = t.desc;
            if (t.reason) obj.reason = t.reason;
            return obj;
          };
          const merged = [...byPath.values()].map(toStored);
          // backlog.fix.refine-apply-keeps-approved-target-files: on an approved story, naming only
          // files already listed the same way must not reformat the list. Compared as it would be saved.
          if (asRead.data.arch_verdict === "approved"
            && JSON.stringify(merged) === JSON.stringify(existing.map(toStored))) {
            applied.push({
              type,
              result: incoming.length > 0
                ? "skipped (already listed) " + incoming.map(t => t.path).join(", ")
                : "skipped — payload named no usable file",
            });
            continue;
          }
          fmObj.targetFiles = merged;
          frontmatter = yaml.dump(fmObj, { lineWidth: -1 }).trim();
          applied.push({ type: type, result: "added " + files.length + " target files" });
          historyLines.push("- Added targetFiles: " + incoming.map(t => t.path).join(", "));
        }
      }

      if (type === "add_code_snippet") {
        const snippetFile = data?.file;
        if (snippetFile) {
          // Skip if story body already has context for this file — unless it's a stale truncated snippet
          const targetHeader = "### Target: " + snippetFile;
          const snippetHeader = "### Code Snippet: " + snippetFile;
          const existingHeaderIdx = body.indexOf(targetHeader) !== -1 ? body.indexOf(targetHeader) : body.indexOf(snippetHeader);
          if (existingHeaderIdx !== -1) {
            // Check if the existing section is a stale head+tail injection
            const sectionText = body.slice(existingHeaderIdx);
            const nextSectionIdx = sectionText.indexOf("\n### ", 1);
            const sectionContent = nextSectionIdx !== -1 ? sectionText.slice(0, nextSectionIdx) : sectionText;
            if (!sectionContent.includes("lines omitted")) {
              applied.push({ type: type, result: "skipped (already present) " + snippetFile });
              continue;
            }
            // Stale truncated snippet — strip it and re-inject fresh
            const endIdx = nextSectionIdx !== -1 ? existingHeaderIdx + nextSectionIdx : body.length;
            body = body.slice(0, existingHeaderIdx).trimEnd() + body.slice(endIdx);
          }
          // backlog.fix.gate-excerpts-withhold-protected-paths: no snippet of a protected path enters
          // the story note or the response.
          const snippetEgress = contentEgressDecision(projectRoot, snippetFile);
          if (!snippetEgress.allowed) {
            applied.push({ type: type, result: `content withheld: ${snippetFile} is a protected path (${snippetEgress.reason})`, inapplicable: true, cause: "content_withheld", file: snippetFile });
            continue;
          }
          let snippet = null;
          let snippetNote = null;
          try {
            const fullPath = path.join(projectRoot, snippetFile);
            const fileContent = await fs.readFile(fullPath, "utf8");
            const allLines = fileContent.split("\n");
            const MAX_LINES = 120;
            if (allLines.length <= MAX_LINES) {
              snippet = fileContent;
            } else {
              // Try function-aware extraction: find function name from matching targetFiles desc
              let funcName = null;
              try {
                let fmObj;
                try { fmObj = yaml.load(frontmatter) || {}; } catch { fmObj = {}; }
                const targets = Array.isArray(fmObj.targetFiles) ? fmObj.targetFiles : [];
                const matchingTarget = targets.find(t => t.path === snippetFile || t.path === snippetFile.replace(/^\//, ""));
                if (matchingTarget?.desc) {
                  // Extract backtick-quoted identifier first (most precise)
                  const btMatch = matchingTarget.desc.match(/`([a-zA-Z_$][a-zA-Z0-9_$]*)`/);
                  if (btMatch) {
                    funcName = btMatch[1];
                  } else {
                    // Try "function/method/handler <name>"
                    const kwMatch = matchingTarget.desc.match(/\b(?:function|method|handler)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/i);
                    if (kwMatch) funcName = kwMatch[1];
                  }
                }
              } catch { /* ignore — fall through to head+tail */ }

              if (funcName) {
                const sliceResult = getSliceWithContext(fileContent, funcName, 5);
                if (sliceResult) {
                  snippet = `// Slice: function ${funcName} (lines ${sliceResult.startLine}–${sliceResult.endLine} of ${sliceResult.totalLines})\n` + sliceResult.text;
                  snippetNote = `function-aware slice for ${funcName}`;
                }
              }

              if (!snippet) {
                // Function body extraction: find declaration by name, extract full body via brace-depth counting
                try {
                  let fmObj2;
                  try { fmObj2 = yaml.load(frontmatter) || {}; } catch { fmObj2 = {}; }
                  const targets2 = Array.isArray(fmObj2.targetFiles) ? fmObj2.targetFiles : [];
                  const matchingTarget2 = targets2.find(t => t.path === snippetFile || t.path === snippetFile.replace(/^\//, ""));
                  const desc2 = matchingTarget2?.desc || "";
                  if (desc2) {
                    const candidates2 = new Set();
                    for (const m of desc2.matchAll(/`([a-zA-Z_$][a-zA-Z0-9_$]*)`/g)) candidates2.add(m[1]);
                    for (const m of desc2.matchAll(/\b([a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*)\b/g)) candidates2.add(m[1]);
                    const nameList = [...candidates2].filter(k => k.length > 3);
                    const declPatterns = (name) => [
                      new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\b`),
                      new RegExp(`^\\s*(?:export\\s+)?const\\s+${name}\\s*=`),
                      new RegExp(`^\\s*(?:export\\s+default\\s+)?(?:async\\s+)?function\\s+${name}\\b`),
                      new RegExp(`^\\s*(?:export\\s+)?class\\s+${name}\\b`),
                    ];
                    let fbMatchLine = -1; let fbMatchName = "";
                    outer2: for (const name of nameList) {
                      const pats = declPatterns(name);
                      for (let i = 0; i < allLines.length; i++) {
                        if (pats.some(p => p.test(allLines[i]))) { fbMatchLine = i; fbMatchName = name; break outer2; }
                      }
                    }
                    if (fbMatchLine >= 0) {
                      let depth = 0; let started = false; let endLine = fbMatchLine;
                      for (let i = fbMatchLine; i < allLines.length; i++) {
                        for (const ch of allLines[i]) {
                          if (ch === "{") { depth++; started = true; } else if (ch === "}") { depth--; }
                        }
                        if (started && depth === 0) { endLine = i; break; }
                      }
                      if (started) {
                        snippet = `// Context: function body for "${fbMatchName}" (lines ${fbMatchLine + 1}–${endLine + 1} of ${allLines.length})\n` + allLines.slice(fbMatchLine, endLine + 1).join("\n");
                        snippetNote = `function body for "${fbMatchName}" (lines ${fbMatchLine + 1}–${endLine + 1})`;
                      }
                    }
                  }
                } catch { /* fall through to keyword injection */ }
              }

              if (!snippet) {
                // Keyword-based context injection: extract candidate keywords from desc,
                // find first line in file containing any keyword, inject surrounding context.
                try {
                  let fmObj;
                  try { fmObj = yaml.load(frontmatter) || {}; } catch { fmObj = {}; }
                  const targets = Array.isArray(fmObj.targetFiles) ? fmObj.targetFiles : [];
                  const matchingTarget = targets.find(t => t.path === snippetFile || t.path === snippetFile.replace(/^\//, ""));
                  const desc = matchingTarget?.desc || "";
                  if (desc) {
                    // Extract backtick-quoted identifiers and camelCase words from desc
                    const candidates = new Set();
                    for (const m of desc.matchAll(/`([a-zA-Z_$][a-zA-Z0-9_$]*)`/g)) candidates.add(m[1]);
                    for (const m of desc.matchAll(/\b([a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*)\b/g)) candidates.add(m[1]);
                    const keywordList = [...candidates].filter(k => k.length > 3);
                    if (keywordList.length > 0) {
                      let matchLine = -1;
                      let matchKeyword = "";
                      for (let i = 0; i < allLines.length; i++) {
                        if (allLines[i].trimStart().startsWith("import ")) continue;
                        for (const kw of keywordList) {
                          if (allLines[i].includes(kw)) { matchLine = i; matchKeyword = kw; break; }
                        }
                        if (matchLine >= 0) break;
                      }
                      if (matchLine >= 0) {
                        const CONTEXT = 15;
                        const start = Math.max(0, matchLine - CONTEXT);
                        const end = Math.min(allLines.length - 1, matchLine + CONTEXT);
                        snippet = `// Context: keyword match for "${matchKeyword}" (lines ${start + 1}–${end + 1} of ${allLines.length})\n` + allLines.slice(start, end + 1).join("\n");
                        snippetNote = `keyword-match context for "${matchKeyword}" (lines ${start + 1}–${end + 1})`;
                      }
                    }
                  }
                } catch { /* ignore — fall through to head+tail */ }
              }

              if (!snippet) {
                // Fall back: first 80 lines (imports, structure) + last 30 lines (exports, module boundary)
                const head = allLines.slice(0, 80).join("\n");
                const tail = allLines.slice(-30).join("\n");
                snippet = head + "\n\n// ... (" + (allLines.length - 110) + " lines omitted) ...\n\n" + tail;
              }
            }
          } catch (e) {
            snippet = "// Could not read " + snippetFile;
          }
          if (snippet) {
            // A NO-OP MUST NEVER REPORT SUCCESS — and neither must a write that will not survive.
            //
            // If the body is already over the cap, the prune below is GUARANTEED to strip a
            // `### Target:` section before the note is written (bodyThreshold is always strictly
            // below the byte count the gate measures). Injecting here would push an `applied[]`
            // entry claiming an injection that disk will not hold, and — because the suggester's
            // convergence signal is that same section — guarantee the suggestion re-fires next
            // round. Deliver the snippet out of band instead and say so.
            // backlog.fix.refine-projective-headroom-guard: the test is PROJECTIVE.
            //
            // It used to compare the PRE-injection body against the cap, which left
            // a note that fits today but not after the injection passing the guard:
            // the section was written, the prune below stripped it before the write,
            // and the ledger entry was labelled NOT DURABLE. Observed on a 7,448-byte
            // body with 744 bytes of headroom. The headroom test omitted the size of
            // what it was about to add.
            //
            // The framing term is built from the SAME string the writer below
            // interpolates — sectionFor("") is exactly the non-payload cost — so it
            // cannot drift from an estimate. The payload term is the extracted
            // `snippet`, never the file on disk: the extractor bounds large targets
            // near 110 lines, so a whole-file measurement would over-estimate by an
            // order of magnitude in the direction that arms the guard.
            //
            // All three terms use String.prototype.length, matching the existing
            // `body.length` operand this replaces. Comparison stays strictly-greater
            // so the boundary is unchanged.
            const projectedBodyLength = body.length + targetSectionFor(snippetFile, "").length + snippet.length;

            if (projectedBodyLength > MAX_NOTE_BODY_BYTES) {
              outOfBandContextItems.push({ file: snippetFile, content: snippet });
              const marker = outOfBandMarkerFor(snippetFile);
              // OBSERVED, not assumed. On a second identical round the durable marker is already
              // present, so the body is NOT changed — and this used to report "delivered ... out of
              // band" anyway, claiming an action it did not perform. The note growing by a byte per
              // apply hid it: tests/unit/refine-note-size-cap-search-gate.test.mjs AC-6 compares
              // round 1 against round 2 modulo the `updated:` stamp, and the growth byte made them
              // differ regardless, so its stall check never fired. Byte-stability removed that
              // second vacuity mechanism and exposed this. The context is still delivered out of
              // band either way; only the CLAIM is now sourced from whether the note changed.
              const markerAlreadyPresent = body.includes(marker);
              if (!markerAlreadyPresent) body = insertBeforeArchGuidance(body, "\n\n" + marker + "\n");
              const oobMsg = markerAlreadyPresent
                ? "skipped — code context for " + snippetFile +
                  " was already delivered out of band; the note already carries the durable marker " +
                  "and this apply changed nothing"
                : "delivered code context for " + snippetFile +
                  " out of band (note body would exceed the " + MAX_NOTE_BODY_BYTES +
                  "-byte cap once the section is added; an injected section would not survive the prune)";
              applied.push({ type: type, result: oobMsg, outOfBand: true, file: snippetFile });
              if (!markerAlreadyPresent) {
                historyLines.push("- Delivered code context for " + snippetFile + " out of band (note over size cap)");
              }
            } else {
              body = insertBeforeArchGuidance(body, targetSectionFor(snippetFile, snippet));
              const resultMsg = snippetNote ? "injected " + snippetNote + " from " + snippetFile : "injected code context from " + snippetFile;
              applied.push({ type: type, result: resultMsg, injectedHeader: "### Target: " + snippetFile });
              historyLines.push("- " + resultMsg.charAt(0).toUpperCase() + resultMsg.slice(1));
            }
          }
        }
      }

      if (type === "add_test_exemplar") {
        const editTargetDirs = data?.editTargetDirs || [];
        // backlog.fix.build-governor-self-heal: the dedup moved DOWN, to where the section that would
        // be written is actually known.
        //
        // It used to sit here as `body.includes("### Test Exemplar:")` — a bare header check, so ANY
        // prior exemplar suppressed EVERY future injection forever, and the caller was told "skipped
        // (already present)" while being handed `ok: true` and "now go re-plan". That is the loop.
        //
        // It cannot be answered here: the header this handler writes names the exemplar it COPIES
        // FROM (`### Test Exemplar: <chosen exemplar>`), not the target file — so the correct
        // question ("would this change anything?") is only answerable once `best` is chosen, below.
        // Its two siblings in this file already work this way: add_code_snippet re-injects when the
        // existing section is a stub, add_search_pattern filters to genuinely-new anchors. This was
        // the lone presence-based outlier.
        // Find a similar existing test file — prefer one testing code in the same directory
        let exemplar = null;
        try {
          const chosen = await selectTestExemplar(projectRoot, editTargetDirs);
          if (chosen.kind === "file") {
            const best = chosen.best;
            // backlog.fix.build-governor-self-heal: EFFECT-AWARE dedup. `best` is the exemplar we are
            // about to copy from, and it is what the section header names — so THIS is the only place
            // the question "would writing it change anything?" can honestly be answered. If that exact
            // section is already in the body, injecting it is a genuine no-op, and the caller is told
            // so (and, crucially, is NOT told to go re-plan an unchanged story).
            if (body.includes("### Test Exemplar: " + best)) {
              applied.push({ type, result: `skipped (exemplar from ${best} already present)` });
              continue;
            }
            exemplar = chosen.exemplar;
            const redactedNote = chosen.redactedNote;
            body = insertBeforeArchGuidance(body, "\n\n" + TEST_EXEMPLAR_HEADING_PREFIX + best + "\n\n" + TEST_EXEMPLAR_SIGNATURE_LINE + "\n\n" + FENCE + chosen.lang + "\n" + exemplar + "\n" + FENCE + "\n");
            applied.push({ type, result: "injected test exemplar from " + best + redactedNote });
            historyLines.push("- Injected test exemplar from " + best + redactedNote);
          } else {
            const { framework, template, lang } = chosen;
            // EFFECT-AWARE dedup keyed to the exact header this branch writes (one value for both the
            // check and the write): a repeat apply is a genuine no-op, not a second injection.
            const fallbackHeader = TEST_EXEMPLAR_HEADING_PREFIX + "(framework fallback — " + framework + ")";
            if (body.includes(fallbackHeader)) {
              applied.push({ type, result: `skipped (framework fallback template (${framework}) already present)` });
              continue;
            }
            body = insertBeforeArchGuidance(body, "\n\n" + fallbackHeader + "\n\n" + TEST_EXEMPLAR_FALLBACK_SIGNATURE_LINE + "\n\n" + FENCE + lang + "\n" + template + "\n" + FENCE + "\n");
            applied.push({ type, result: "injected framework fallback template (" + framework + ")" });
            historyLines.push("- Injected framework fallback template (" + framework + ")");
          }
        } catch (e) {
          applied.push({ type, result: "exemplar search failed: " + e.message });
        }
      }

      if (type === "add_search_pattern") {
        const targetFile = data?.file;
        if (!targetFile) {
          applied.push({ type, result: "skipped — no file specified", inapplicable: true, cause: "absent_payload" });
          continue;
        }

        // Find the ### Target: <file> section in the body
        // backlog.fix.build-prompt-story-edits-route-through-refine (ARCH round 2, item 11): every history
        // entry must stay ONE `- ` line. The ARCH digest strips only the contiguous `- ` lines after a
        // `## Refinement History (` heading, so a raw multi-line anchor would leave its later lines inside
        // the digest. Keep the first line and count the rest; the full anchor is in its @@SEARCH block.
        const historyAnchorSummary = (anchor) => {
          const anchorLines = String(anchor).split(/\r\n|\r|\n/);
          return anchorLines.length === 1 ? anchorLines[0] : anchorLines[0] + " [+" + (anchorLines.length - 1) + " more line(s)]";
        };
        // backlog.fix.build-prompt-story-edits-route-through-refine (ARCH round 1, item 2): every route
        // below writes a marked `### <file>` + @@SEARCH block, which extractMustEditPaths reads into the
        // plan's must-edit set and the ARCH subject digest excludes. So data.file must already be a
        // frontmatter targetFiles path on EVERY route (Target splice, extraction, disk fallback, append).
        let anchorTargets;
        try { anchorTargets = normalizeTargetFiles((yaml.load(frontmatter) || {}).targetFiles); } catch { anchorTargets = []; }
        if (!anchorTargets.some(t => t.path === targetFile)) {
          applied.push({ type, result: "skipped — " + targetFile + " is not a frontmatter targetFiles path; anchors are written only for declared targets", inapplicable: true, cause: "file_not_in_target_files", file: targetFile });
          continue;
        }
        // backlog.fix.gate-excerpts-withhold-protected-paths: a protected target's anchors are neither
        // verified against it nor extracted from it (or from a Target section for it), and nothing of
        // it enters the story note.
        const anchorBodyEgress = contentEgressDecision(projectRoot, targetFile);
        if (!anchorBodyEgress.allowed) {
          applied.push({ type, result: `content withheld: ${targetFile} is a protected path (${anchorBodyEgress.reason})`, inapplicable: true, cause: "content_withheld", file: targetFile });
          continue;
        }
        // Caller-supplied anchors must occur verbatim in the file on disk. Each that does not is
        // rejected (anchor_not_in_file) and never written; if none survives, nothing is written.
        let verifiedCallerAnchors = null;
        if (Array.isArray(data?.anchors) && data.anchors.length > 0) {
          let diskSource = null;
          try { diskSource = await fs.readFile(path.join(projectRoot, targetFile), "utf8"); } catch { diskSource = null; }
          verifiedCallerAnchors = [];
          for (const anchor of data.anchors) {
            if (typeof anchor === "string" && anchor !== "" && diskSource !== null && diskSource.includes(anchor)) {
              verifiedCallerAnchors.push(anchor);
            } else {
              applied.push({ type, result: "skipped — anchor does not occur verbatim in " + targetFile + " on disk: " + String(anchor), inapplicable: true, cause: "anchor_not_in_file", file: targetFile, anchor });
            }
          }
          if (verifiedCallerAnchors.length === 0) continue;
        }
        // No `### Target:` section, or one without a fence: append the verified caller anchors at the end
        // of the reviewable body (before `## ARCH Guidance`), in the row-5 marked identity shape.
        const appendCallerAnchors = () => {
          const fresh = verifiedCallerAnchors.filter(anchor => !body.includes(`@@SEARCH\n${anchor}\n`));
          if (fresh.length === 0) {
            applied.push({ type, result: "skipped — all " + verifiedCallerAnchors.length + " anchor(s) already present in " + targetFile });
            return;
          }
          const blocks = fresh.map(anchor =>
            `${REFINE_ANCHOR_MARKER}\n### ${targetFile}\n\n@@SEARCH\n${anchor}\n@@REPLACE\n${anchor}\n@@END`
          ).join("\n\n");
          body = insertBeforeArchGuidance(body, "\n\n" + blocks + "\n");
          applied.push({ type, result: "appended " + fresh.length + " verified SEARCH anchor(s) for " + targetFile + " (no ### Target: section)", anchors: fresh });
          historyLines.push("- Appended " + fresh.length + " verified SEARCH anchors for " + targetFile + ": " + fresh.slice(0, 2).map(historyAnchorSummary).join(", "));
        };
        const sectionHeader = "### Target: " + targetFile;
        const sectionStart = body.indexOf(sectionHeader);
        if (sectionStart === -1) {
          if (verifiedCallerAnchors) appendCallerAnchors();
          else applied.push({ type, result: "skipped — no ### Target: section found for " + targetFile, manual: true, hint: "Add a ### Target: " + targetFile + " section with the file content first" });
          continue;
        }

        // Extract code content from the fenced block within this section
        const sectionText = body.slice(sectionStart);
        const fenceMatch = sectionText.match(/```[\w]*\n([\s\S]*?)```/);
        if (!fenceMatch) {
          if (verifiedCallerAnchors) appendCallerAnchors();
          else applied.push({ type, result: "skipped — no code fence found in ### Target: section for " + targetFile, manual: true, hint: "The snippet content appears to be missing or malformed" });
          continue;
        }

        const codeContent = fenceMatch[1];
        // Use caller-provided anchors verbatim when supplied — they may contain JSX markers,
        // comment anchors, or other insertion-point patterns that extractAnchorPatterns()
        // cannot detect (it only matches function/class/export signatures).
        const anchors = (Array.isArray(data?.anchors) && data.anchors.length > 0)
          ? verifiedCallerAnchors
          : extractAnchorPatterns(codeContent);

        if (anchors.length === 0) {
          // Fallback: read the actual file from disk and scan for the first export declaration
          let fallbackAnchor = null;
          try {
            const fullSource = await fs.readFile(path.join(projectRoot, targetFile), "utf8");
            const exportPatterns = [
              /^export\s+async\s+function\s+\w+/,
              /^export\s+function\s+\w+/,
              /^export\s+class\s+\w+/,
              /^export\s+const\s+\w+/,
              /^export\s+default\s+/,
            ];
            for (const line of fullSource.split("\n")) {
              const trimmed = line.trim();
              if (trimmed && exportPatterns.some(p => p.test(trimmed))) {
                fallbackAnchor = trimmed;
                break;
              }
            }
          } catch { /* file read error — fall through to manual:true */ }

          if (!fallbackAnchor) {
            applied.push({ type, result: "no extractable anchors found in " + targetFile, manual: true, hint: "Add SEARCH patterns manually — look for function signatures, export statements, or class declarations near the target edit location" });
            historyLines.push("- add_search_pattern: no anchors found in " + targetFile + " snippet or file — manual review needed");
            continue;
          }

          if (body.includes(`@@SEARCH\n${fallbackAnchor}\n`)) {
            applied.push({ type, result: "skipped — fallback anchor already present for " + targetFile, anchors: [fallbackAnchor] });
            continue;
          }
          const fallbackBlock = "\n\n" + REFINE_ANCHOR_MARKER + "\n### " + targetFile + "\n\n@@SEARCH\n" + fallbackAnchor + "\n@@REPLACE\n" + fallbackAnchor + "\n@@END";
          const fenceEndOffsetFallback = sectionStart + fenceMatch.index + fenceMatch[0].length;
          body = body.slice(0, fenceEndOffsetFallback) + fallbackBlock + body.slice(fenceEndOffsetFallback);
          applied.push({ type, result: "injected 1 fallback SEARCH anchor for " + targetFile + " (read from disk)", anchors: [fallbackAnchor] });
          historyLines.push("- Injected fallback anchor for " + targetFile + " (from disk read): " + fallbackAnchor);
          continue;
        }

        // Inject complete @@SEARCH/@@REPLACE/@@END blocks — one per anchor.
        // Skip anchors that already have a @@SEARCH block in the body to prevent duplication.
        const newAnchors = anchors.filter(anchor => !body.includes(`@@SEARCH\n${anchor}\n`));
        if (newAnchors.length === 0) {
          applied.push({ type, result: "skipped — all " + anchors.length + " anchor(s) already present in " + targetFile });
          continue;
        }
        const searchBlocksText = "\n\n" + newAnchors.map(anchor =>
          `${REFINE_ANCHOR_MARKER}\n### ${targetFile}\n\n@@SEARCH\n${anchor}\n@@REPLACE\n${anchor}\n@@END`
        ).join("\n\n");
        const fenceEndOffset = sectionStart + fenceMatch.index + fenceMatch[0].length;
        body = body.slice(0, fenceEndOffset) + searchBlocksText + body.slice(fenceEndOffset);

        const skippedCount = anchors.length - newAnchors.length;
        const skippedNote = skippedCount > 0 ? ` (${skippedCount} skipped — already present)` : "";
        applied.push({ type, result: "injected " + newAnchors.length + " SEARCH anchor patterns for " + targetFile + skippedNote, anchors: newAnchors });
        historyLines.push("- Injected " + newAnchors.length + " SEARCH anchors for " + targetFile + ": " + newAnchors.slice(0, 2).map(historyAnchorSummary).join(", "));
      }

      if (type === "clarify_ac") {
        const criteria = data?.criteria;
        if (criteria && Array.isArray(criteria)) {
          const newCriteria = criteria.map(function(c) { return "- [ ] " + c; }).join("\n");
          body = insertBeforeArchGuidance(body, "\n" + newCriteria + "\n");
          applied.push({ type: type, result: "added " + criteria.length + " acceptance criteria" });
          historyLines.push("- Added " + criteria.length + " acceptance criteria");
        }
      }

      if (type === "create_file_directive") {
        const filePath = data?.file;
        if (!filePath) continue;
        // Frontmatter op:edit wins — don't inject a CREATE FILE directive for an edit target
        // (it would re-stamp op:edit→op:create downstream; see uat-calc-0629-2).
        if (isFrontmatterEditTarget(frontmatter, filePath)) {
          applied.push({ type, result: "skipped — " + filePath + " is op:edit (frontmatter op wins)" });
          continue;
        }
        if (body.includes("// CREATE FILE: " + filePath)) {
          applied.push({ type, result: "directive already present for " + filePath });
          continue;
        }
        const directive = "// CREATE FILE: " + filePath;
        if (body.includes("## Files to Create")) {
          body = body.replace(/(## Files to Create\n+)/, "$1" + directive + "\n");
        } else {
          const insertPoint = body.indexOf("## Code Changes");
          if (insertPoint > 0) {
            body = body.slice(0, insertPoint) + "## Files to Create\n\n" + directive + "\n\n" + body.slice(insertPoint);
          } else {
            body = insertBeforeArchGuidance(body, "\n\n## Files to Create\n\n" + directive + "\n");
          }
        }
        applied.push({ type, result: "injected CREATE FILE directive for " + filePath });
        historyLines.push("- Injected CREATE FILE directive: " + filePath);
      }

      if (type === "acknowledge_multi_file") {
        try {
          const fmObj = yaml.load(frontmatter) || {};
          fmObj.multiFileAcknowledged = true;
          frontmatter = yaml.dump(fmObj, { lineWidth: -1, quotingType: '"', forceQuotes: true }).trim();
          applied.push({ type, result: "set multiFileAcknowledged: true in frontmatter" });
          historyLines.push("- Acknowledged multi-file story (multiFileAcknowledged: true)");
        } catch { applied.push({ type, result: "failed to parse frontmatter" }); }
      }

      if (type === "acknowledge_destructive_rewrite") {
        // Authorize specific target paths for a full-file rewrite so checkDestructiveEdit
        // permits a >100-line edit_file on them (mirrors acknowledge_multi_file). Per-target,
        // never plan-wide: use the refinement's explicit `files` list, else all op:edit targets.
        try {
          const fmObj = yaml.load(frontmatter) || {};
          let files = Array.isArray(data?.files) ? data.files.filter((f) => typeof f === "string") : [];
          if (files.length === 0) {
            const tfs = Array.isArray(fmObj.targetFiles) ? fmObj.targetFiles : [];
            files = tfs
              .filter((tf) => tf && typeof tf === "object" && (tf.op === "edit" || tf.action === "EDIT"))
              .map((tf) => tf.path)
              .filter((p) => typeof p === "string");
          }
          const existing = Array.isArray(fmObj.destructiveRewriteFiles) ? fmObj.destructiveRewriteFiles : [];
          fmObj.destructiveRewriteFiles = [...new Set([...existing, ...files])];
          frontmatter = yaml.dump(fmObj, { lineWidth: -1, quotingType: '"', forceQuotes: true }).trim();
          applied.push({ type, result: `authorized destructive rewrite for ${fmObj.destructiveRewriteFiles.length} file(s)` });
          historyLines.push(`- Authorized destructive rewrite (destructiveRewriteFiles: ${fmObj.destructiveRewriteFiles.join(", ")})`);
        } catch { applied.push({ type, result: "failed to parse frontmatter" }); }
      }

      if (type === "fix_target_files") {
        // Frontmatter op:edit wins — never inject CREATE FILE directives for edit targets.
        const missingFiles = (data?.missingFiles || []).filter(f => !isFrontmatterEditTarget(frontmatter, f));
        if (missingFiles.length > 0) {
          // Add CREATE FILE directives for each missing file
          const directives = missingFiles.map(f => "// CREATE FILE: " + f).join("\n");
          // Check if section already exists
          if (body.includes("## Files to Create")) {
            // Append to existing section
            body = body.replace(/(## Files to Create\n+)/, "$1" + directives + "\n");
          } else {
            // Add new section before Code Changes or at end
            const insertPoint = body.indexOf("## Code Changes");
            if (insertPoint > 0) {
              body = body.slice(0, insertPoint) + "## Files to Create\n\n" + directives + "\n\n" + body.slice(insertPoint);
            } else {
              body = insertBeforeArchGuidance(body, "\n\n## Files to Create\n\n" + directives + "\n");
            }
          }
          applied.push({ type: type, result: "added CREATE FILE directives for " + missingFiles.length + " files" });
          historyLines.push("- Added CREATE FILE directives: " + missingFiles.join(", "));
        }
      }

      // ── backlog.fix.refine-noop-escalation-false-positive: NO SILENT DROPS ──
      //
      // Every `data?.file` / `data?.files` handler above guards on a resolvable path with no `else`.
      // A refinement whose payload did not survive — or that names no file at all — used to fall out
      // of this loop having pushed NOTHING. `applied` stayed empty, the `skipped` filter below
      // filtered an empty array to an empty array, and the caller was told three refinements did
      // nothing with zero reason given for any of them. That empty ledger is what made a false
      // `refine_noop` indistinguishable from a real one.
      //
      // Fixed as a class rather than per-handler: if an iteration recorded nothing, record why.
      // DEFERRED_TYPES are handled by the dedicated single-type loops further down, which write
      // their own records — recording them here too would double-count them.
      const DEFERRED_TYPES = new Set(["fix_numeric_assertion", "fix_test_assertion", "disk_fetch_context"]);
      if (applied.length === appliedCountBefore && !DEFERRED_TYPES.has(type)) {
        const namesAFile = data?.file !== undefined || data?.files !== undefined
          || data?.suggestedFiles !== undefined;

        // backlog.fix.refine-inapplicable-status: arms 1 and 3 are OBSERVATIONS —
        // the type is not in the vocabulary, or no payload field was supplied at
        // all. Arm 2 is NOT. `namesAFile` tests only that a field was PRESENT; it
        // never observes that the file was empty or unresolvable. A handler that
        // ran against a real file and correctly wrote nothing lands here, and
        // stamping it would assert a quantity nobody measured — R1 of
        // notes/design.evidence-bound-reporting-invariant.md, the defect this
        // status exists to remove. So arm 2 declines without a marker.
        let reason;
        let cause = null;
        if (!REFINEMENT_TYPES.includes(type)) {
          reason = `skipped — unrecognized refinement type "${type}"`;
          cause = "unrecognized_type";
        } else if (namesAFile) {
          reason = "skipped — payload named no usable file (empty or unresolvable)";
        } else {
          reason = "skipped — refinement carried no payload; suggestion fields (file/files) were absent";
          cause = "absent_payload";
        }
        applied.push(cause ? { type, result: reason, inapplicable: true, cause } : { type, result: reason });
      }
    }

    // ── backlog.fix.build-governor-self-heal: DID THE REFINEMENTS ACTUALLY CHANGE ANYTHING? ──
    //
    // THE BUG THIS EXISTS TO KILL: this function used to return `ok: true` AND `requiredNext:
    // rks_plan` after changing NOTHING. It told the Build Governor "success — now go re-plan", the
    // Governor obediently re-planned a BYTE-IDENTICAL story, got the identical failure, refined
    // again, was told "success" again… forever. The retry could never converge, because the feedback
    // never changed the input. A greenfield UAT only completed because a human stepped in.
    //
    // A no-op that reports success is the defect. The dedup was merely how it got there. This is the
    // third instance of this exact class in this project (v0.27.0: the planner named nothing it had
    // dropped; v0.27.1: the task-mode guard never fired), so it is fixed as a class: if we changed
    // nothing, we SAY SO, loudly and machine-readably, and we do NOT tell anyone to re-plan.
    //
    // FOUR CLAUSES, and all four are load-bearing in BOTH directions — a false escalation breaks
    // successful applies just as badly as a missed one leaves the loop spinning:
    //   1. zero body delta
    //   2. zero refinement-driven frontmatter delta
    //   3. zero outOfBandContext        — `disk_fetch_context` deliberately does not touch the note
    //                                     ("Story note body is NOT modified"), yet it really did work
    //   4. no disk-side effect          — `fix_numeric_assertion` patches the TEST FILE on disk and
    //                                     leaves the note alone. Real effect, zero note delta.
    // Without (3) and (4), a note-delta-only detector would escalate on a SUCCESSFUL apply.
    // Clauses 1 and 2, captured HERE — this is the only point where `body`/`frontmatter` still hold
    // exactly what the refinements did and nothing else. Everything below rewrites them for its own
    // reasons. The verdict is USED further down, once clauses 3 and 4 exist.
    const DISK_EFFECT_TYPES = new Set(["fix_numeric_assertion"]);
    const hadDiskSideEffect = applied.some(
      (a) => DISK_EFFECT_TYPES.has(a?.type) && !String(a?.result || "").startsWith("skipped"),
    );
    // "NOTHING HAPPENED" WITH `manual: true` IS NOT A NO-OP, and conflating it is the
    // over-detection direction — a false escalation kills a healthy build exactly as surely as a
    // missed one loops: `manual: true` is a real, actionable outcome: "I cannot do this
    // automatically, a human must add the pattern." The Build Governor already has a dedicated
    // recovery branch for it. It is not a story that cannot converge. Only a refinement that MEANT
    // to change the story and failed to is.
    const hadManualRequest = applied.some((a) => a?.manual === true);
    const refinementsChangedNote =
      body !== bodyBeforeRefinements || frontmatter !== frontmatterBeforeRefinements;

    // ── backlog.fix.refine-prune-destroys-authored-create-blocks: AC4 ─────────────────────────
    //
    // SNAPSHOTTED HERE, NOT AT THE GATE. This is the whole fix, and the position is the fix.
    //
    // Between :1283 (where bodyBeforeRefinements is taken) and this line, every write to `body`
    // is a refinement handler. Immediately BELOW this line the history append rewrites `body`
    // unconditionally whenever any handler pushed a history line — and acknowledge_multi_file,
    // whose handler touches frontmatter ONLY, pushes one. So the same comparison evaluated at
    // the cap gate is TRUE for a refinement that changed no body content, the gate opens, and
    // the prune destroys authored create blocks. That is the 384-line field instance.
    //
    // MUST NOT reuse refinementsChangedNote above: it is body-OR-frontmatter, so it is true for
    // that same case. This is the body half alone, read before the bookkeeping append.
    const bodyDirty = body !== bodyBeforeRefinements;

    if (historyLines.length > 0) {
      const newHistoryLines = historyLines.filter(line => !body.includes(line));
      if (newHistoryLines.length > 0) {
        const timestamp = new Date().toISOString().split("T")[0];
        body = insertBeforeArchGuidance(body, "\n\n" + REFINEMENT_HISTORY_HEADING_PREFIX + timestamp + ")\n" + newHistoryLines.join("\n") + "\n");
      }
    }

    // Never reformat the list of an approved story: targetFiles is in the ARCH digest.
    let targetFilesUpgradeSkipped = null;
    // Auto-upgrade legacy targetFiles format to structured
    try {
      const fmParsed = yaml.load(frontmatter);
      const isTextList = Array.isArray(fmParsed?.targetFiles) && fmParsed.targetFiles.length > 0 && typeof fmParsed.targetFiles[0] === 'string';
      if (isTextList && asRead.data.arch_verdict === "approved") {
        targetFilesUpgradeSkipped = "arch_approved";
      } else if (isTextList) {
        // String targets carry no frontmatter marker, so op is decided by the body directive
        // grammar plan_ready binds (extractCreateFileDirectives) alone. Headings and bullets are
        // never create declarations. backlog.fix.create-target-grammar-drift-refine-and-po-prompt
        const createDirectives = extractCreateFileDirectives(body);
        fmParsed.targetFiles = fmParsed.targetFiles.map(f => {
          const cleanPath = (f.startsWith('"') && f.endsWith('"')) ? f.slice(1, -1) : f;
          const isCreate = createDirectives.some((d) => createTargetPathsMatch(d, cleanPath));
          return {
            path: cleanPath,
            op: isCreate ? 'create' : 'edit',
            desc: `${isCreate ? 'Create' : 'Modify'} ${path.basename(cleanPath)}`,
          };
        });
        frontmatter = yaml.dump(fmParsed, { lineWidth: -1, quotingType: '"', forceQuotes: true }).trim();
      }
    } catch { /* preserve original frontmatter if upgrade fails */ }

    // Handle fix_numeric_assertion: directly patch the test file's count assertion.
    // This is a concrete file-level fix (not a story note injection) — the assertion
    // integer is updated in-place so the next exec run passes without re-planning.
    for (const refinement of refinements) {
      const { type, data: rawData, ...topLevel } = refinement;
      if (type !== "fix_numeric_assertion") continue;
      const { entry, historyLine } = await patchNumericAssertion(projectRoot, { ...topLevel, ...rawData });
      applied.push(entry);
      if (historyLine) historyLines.push(historyLine);
    }

    // Handle fix_test_assertion: write a focused hint to the story note pointing at
    // the specific test file and line that failed. More targeted than add_code_snippet —
    // no full file content injected, just a precise location marker.
    for (const refinement of refinements) {
      const { type, data: rawData, ...topLevel } = refinement;
      if (type !== "fix_test_assertion") continue;
      const data = { ...topLevel, ...rawData };
      const testFile = data?.file;
      const line = data?.line;
      const reason = data?.reason;
      if (!testFile) {
        applied.push({ type, result: "skipped — no file specified", inapplicable: true, cause: "absent_payload" });
        continue;
      }
      // backlog.fix.refine-apply-test-fix-target-scope: checked against targetFiles as read, before any
      // refinement in this call ran, so an add_target_files in the same call cannot widen the scope.
      if (!fileInTargetFiles(asRead.data?.targetFiles, testFile, projectRoot)) {
        applied.push(testFixOutOfScopeEntry(type, testFile));
        continue;
      }
      const sectionHeader = `${TEST_FIX_HEADING_PREFIX}${testFile}${line ? ` (line ${line})` : ''}`;
      if (body.includes(sectionHeader)) {
        applied.push({ type, result: `skipped — fix note already present for ${testFile}` });
        continue;
      }
      const focusedSection = `\n\n${sectionHeader}\n\n${reason || 'Test assertion needs updating.'}\n`;
      body = insertBeforeArchGuidance(body, focusedSection, { trimMode: "trimEnd" });
      historyLines.push(`- Test assertion fix needed: ${testFile}${line ? ':' + line : ''}`);
      applied.push({ type, result: `added focused test fix note for ${testFile}${line ? ':' + line : ''}` });
    }

    // Handle disk_fetch_context: read file from disk and return as out-of-band context.
    // Story note body is NOT modified — this prevents note inflation from worsening
    // the truncation problem on subsequent plan attempts.
    for (const refinement of refinements) {
      const { type, data: rawData, ...topLevel } = refinement;
      if (type !== "disk_fetch_context") continue;
      const data = { ...topLevel, ...rawData };
      const diskFile = data?.file;
      if (!diskFile) {
        applied.push({ type, result: "skipped — no file specified", inapplicable: true, cause: "absent_payload" });
        continue;
      }
      // backlog.fix.gate-excerpts-withhold-protected-paths: a protected path is never disk-fetched.
      const diskEgress = contentEgressDecision(projectRoot, diskFile);
      if (!diskEgress.allowed) {
        applied.push({ type, result: `content withheld: ${diskFile} is a protected path (${diskEgress.reason})`, inapplicable: true, cause: "content_withheld", file: diskFile });
        continue;
      }
      try {
        const content = await fs.readFile(path.join(projectRoot, diskFile), "utf8");
        outOfBandContextItems.push({ file: diskFile, content });
        // The note-change clause is appended AFTER the write, from an observation. Do not
        // reinstate a literal here.
        applied.push({ type, result: `disk-fetched ${diskFile} (${content.length} bytes)`, diskFetch: true });
      } catch (e) {
        applied.push({ type, result: `failed to read ${diskFile}: ${e.message}`, inapplicable: true, cause: "io_error" });
      }
    }

    // Apply size cap before writing.
    //
    // backlog.fix.hardcap-prune-destroys-authored-anchors: this comment used to justify the prune
    // on the premise that the presence of @@SEARCH proves "the planner has already consumed the
    // injected code snippets" — i.e. that anchors are spent residue. THAT PREMISE IS FALSE as of
    // v0.41.0. backlog.fix.po-prompt-edit-target-anchor-obligation requires PO to author an
    // @@SEARCH anchor for EVERY op:edit target, so the sentinel that used to mean "safe to shed"
    // now means "the author's deliverable is in here". The predicate below is deliberately
    // UNCHANGED — the destruction lived in the shed, not the gate, and gating on tool-generated
    // markers would stop the `### Target:` strip running on author-anchored notes, which is out
    // of scope here. What changed is that pruneRefineBlocks no longer sheds anchors at all.
    // `bodyDirty` is PREPENDED, keeping the existing conjunction contiguous — a source-text pin
    // at tests/unit/refine-note-size-cap-search-gate.test.mjs:44 requires
    // `MAX_NOTE_BODY_BYTES && body.includes` to stay adjacent and breaks on a mid-conjunct
    // insertion. A refinement that changed no body content has nothing to prune.
    if (bodyDirty && body.length > MAX_NOTE_BODY_BYTES && body.includes('@@SEARCH')) {
      // The cap bounds the FULL written note (frontmatter block + body), not the body alone,
      // so reserve room for the frontmatter. The phase edit below re-dumps and slightly grows
      // frontmatter, hence the safety margin.
      //
      // NOTE the asymmetry, which is live and load-bearing: the GATE above measures body.length,
      // while this threshold subtracts frontmatter. A large frontmatter drives bodyThreshold to
      // the 1024 floor — making the cap most aggressive on exactly the notes carrying the most
      // authored anchors. That is why refusing rather than shedding matters here specifically.
      const fmBlockLen = ('---\n' + frontmatter.trim() + '\n---\n').length;
      const bodyThreshold = Math.max(1024, MAX_NOTE_BODY_BYTES - fmBlockLen - 128);
      const pruneReport = {};
      body = pruneRefineBlocks(body, { capMode: true, threshold: bodyThreshold, report: pruneReport });
      if (fmBlockLen + body.length > MAX_NOTE_BODY_BYTES) {
        // Retained IN ADDITION to the result field below, never replaced by it — stderr is the
        // only signal an operator watching the server sees.
        process.stderr.write(`[refine] WARNING: note body still exceeds ${MAX_NOTE_BODY_BYTES} bytes after pruning (${fmBlockLen + body.length} bytes) — writing un-shed version, anchors preserved\n`);
      }
      // AC7 — a prune that removed an authored deliverable is a FAILURE, not an advisory.
      // `// CREATE FILE:` directives, their fences and anchor groups are what a PO authored for
      // a targetFile; losing one silently is the defect this story exists to close.
      // Keyed on create directives and anchor groups ONLY — deliberately NOT on fencesShed.
      // AC7 covers "a fence BELONGING TO" a CREATE FILE directive, and a create block is now
      // exempt wholesale, so its fence cannot be shed while the directive survives. A non-zero
      // fencesShed therefore means a `### Target:` snapshot fence was removed, which is the
      // prune's original and intended purpose. Escalating on it would refuse every legitimate
      // snapshot strip. fencesShed remains reported (AC5) so the loss is still visible.
      pruneDestroyedAuthoredContent =
        (pruneReport.createDirectivesShed || 0) > 0 ||
        (pruneReport.anchorsShed || 0) > 0;
      prunePreservedEverything =
        !pruneDestroyedAuthoredContent && (pruneReport.linesShed || 0) === 0;
      prunelossReport = pruneReport;

      if (pruneReport.overflow) {
        // Reported in BODY bytes, matching what the gate measures and what the caller can act on.
        // The stderr line above reports whole-file bytes; the two differ by fmBlockLen and are
        // deliberately named differently so neither can be mistaken for the other.
        noteSizeOverflow = {
          bodyBytes: pruneReport.bodyBytes,
          threshold: pruneReport.threshold,
          maxNoteBodyBytes: MAX_NOTE_BODY_BYTES,
          anchorBlocks: pruneReport.anchorBlocks,
          anchorsShed: pruneReport.anchorsShed,
          createDirectivesShed: pruneReport.createDirectivesShed,
          fencesShed: pruneReport.fencesShed,
          linesShed: pruneReport.linesShed,
          // AC6 — the reassurance is emitted ONLY when it is true. It previously accompanied a
          // note that had just lost 13KB, which is how a destructive write read as an all-clear.
          // Conditional, never a blanket deletion: when nothing was shed the string is unchanged.
          ...(prunePreservedEverything
            ? { note: 'Body exceeds the size cap. Anchor blocks were PRESERVED, not shed — the note was written un-shed. Reduce body size by moving prose into frontmatter (desc, targetFiles[].desc, testRequirements); the gate measures body length only.' }
            : {}),
        };
      }
    }

    // ── backlog.fix.refine-apply-no-growth-fixed-point: DIRECTION A ──
    //
    // `refinementsChangedNote` above is snapshotted BEFORE the prune. That is deliberate and
    // correct for the auto-upgrade, the history append and the `updated` stamp — comparing
    // against those would make every call a no-op. It is WRONG for the prune, which can delete
    // an entire injected section: the call then writes a byte-identical note and still returns
    // ok:true with requiredNext: rks_plan. That is the silent half of this defect.
    //
    // Reconcile against the FINAL body, and only against it. An `applied[]` entry may not claim
    // a header the written note does not hold (AC 5). Direction C above means this should no
    // longer fire for add_code_snippet on a near-cap note; it stays as the general guard, since
    // any future injector that grows the body inherits exactly the same hazard.
    const claimedInjections = applied.filter((a) => a?.injectedHeader);
    const lostInjections = claimedInjections.filter((a) => !body.includes(a.injectedHeader));
    for (const entry of lostInjections) {
      entry.result = "NOT DURABLE — " + entry.result + "; the size-cap prune removed it before the write";
      entry.durable = false;
      entry.inapplicable = true;
      entry.cause = "prune_removed";
    }
    // Every claimed injection was stripped, and nothing else productive was applied: the note
    // that lands is the note we started with, so this call must not report success.
    const allInjectionsLost =
      claimedInjections.length > 0 && lostInjections.length === claimedInjections.length;
    const hasProductiveApplied = applied.some(
      (a) => a?.durable !== false && !String(a?.result || "").startsWith("skipped")
    );

    // ── backlog.fix.build-governor-self-heal: A NO-OP MUST NEVER REPORT SUCCESS ──
    //
    // THE BUG: this function used to return `ok: true` AND `requiredNext: rks_plan` after changing
    // NOTHING. It told the Build Governor "success — now go re-plan", the Governor obediently
    // re-planned a BYTE-IDENTICAL story, got the identical failure, refined again, was told "success"
    // again… forever. The retry could never converge, because the feedback never changed the input.
    // A greenfield UAT only finished because a human stepped in and hand-edited the story.
    //
    // A no-op that reports success is the defect; the dedup was merely how it got there. This is the
    // THIRD instance of this class in this project (v0.27.0: the planner named nothing it dropped;
    // v0.27.1: the task-mode guard never fired), so it is fixed as a class: if we changed nothing, we
    // SAY SO — machine-readably — and we do NOT tell anyone to re-plan.
    //
    // FOUR CLAUSES, all load-bearing in BOTH directions. A FALSE escalation breaks successful applies
    // exactly as badly as a MISSED one leaves the loop spinning:
    //   1+2. the refinements changed neither body nor frontmatter (captured before the loop, because
    //        the auto-upgrade, the size-cap prune and the `updated = Date.now()` stamp below all
    //        rewrite the note on EVERY call — compare against those and nothing is ever a no-op).
    //   3.   no outOfBandContext — `disk_fetch_context` deliberately leaves the note alone ("Story
    //        note body is NOT modified") yet genuinely did work.
    //   4.   no disk side-effect — `fix_numeric_assertion` patches the TEST FILE and leaves the note
    //        alone. Real effect, zero note delta.
    // Without 3 and 4 a note-delta-only detector escalates on a SUCCESSFUL apply.
    // Clause 0 (`allInjectionsLost && !hasProductiveApplied`) is the post-prune reconciliation:
    // the pre-prune snapshot says "changed", the written note says otherwise, and the written
    // note is what the caller will read back. Clauses 1–4 below are unchanged.
    const isNoop =
      (!refinementsChangedNote || (allInjectionsLost && !hasProductiveApplied)) &&
      outOfBandContextItems.length === 0 &&
      !hadDiskSideEffect &&
      !hadManualRequest;

    if (isNoop) {
      const skipped = applied.filter((a) => String(a?.result || "").startsWith("skipped"));

      // backlog.fix.refine-inapplicable-status.
      //
      // `refine_noop` means "the story was already correct". Using it for "this
      // refinement could never have been applied" names the wrong observation, and
      // the two have different remedies: the first says stop, the second says the
      // suggestion was unactionable and the run is healthy. A Governor obeying the
      // Build prompt's STOP rule on the second kills a run that was fine.
      //
      // Computed off the LEDGER, never off the refinement's `type` — a type says
      // what was asked for, not what was observed. Every entry must carry a marker
      // stamped at the site that made the observation; a MIXED call is still a
      // no-op, because something in it did run and decline on its merits.
      const allInapplicable = applied.length > 0 && applied.every((a) => a?.inapplicable === true);
      const status = allInapplicable ? "refine_inapplicable" : "refine_noop";
      const causes = allInapplicable
        ? [...new Set(applied.map((a) => a?.cause).filter(Boolean))]
        : [];

      try {
        const collector = getTelemetryCollector();
        collector.emit("refine.apply", projectId, {
          problemId, appliedCount: applied.length, success: false, reason: status,
        });
      } catch (e) { /* telemetry is best-effort */ }

      // Note is NOT written back: there is nothing to write. The phase stamp below is skipped too —
      // stamping `arch-approved` on a story we did not change would be a third lie.
      return {
        ok: false,
        status,
        problemId,
        applied,
        // The dissent that was always here and that nothing ever read. Now it is the headline.
        historyAppended: false,
        reason: allInapplicable
          ? "refine_apply changed nothing because EVERY refinement handed in was unactionable — " +
            `cause${causes.length > 1 ? "s" : ""}: ${causes.join(", ")}. ` +
            "This is NOT a stuck story and NOT a no-op: the story was never evaluated on its merits, " +
            "so re-planning it is neither required nor forbidden by this result. " +
            "Fix the named cause in the refinement payload and apply again, or proceed with the run. " +
            "Read `escalation.skipped` for the per-refinement cause."
          :
          "refine_apply changed NOTHING — the story is byte-identical. Re-planning it unchanged would " +
          "produce the identical plan and the identical failure. " +
          (skipped.length
            ? `Every refinement was skipped: ${skipped.map((s) => `${s.type} (${s.result})`).join("; ")}. `
            : "No refinement produced an effect. ") +
          // backlog.fix.refine-noop-escalation-false-positive: this used to assert "not recoverable
          // by retrying" unconditionally. That is now false for a FIRST no-op — the state machine
          // self-loops and only escalates on a consecutive repeat, precisely because a no-op is
          // often a false positive whose cause is named in `skipped` below. This function cannot
          // see the streak counter (it lives on the Governor session), so it must not claim
          // terminality it cannot know.
          "Read `escalation.skipped` for the per-refinement cause before deciding what to do next.",
        escalation: {
          kind: status,
          // Every refinement handed in is now accounted for here — a declined one is recorded with
          // its reason rather than dropped, so an empty `skipped` alongside a non-empty
          // `refinements` input is no longer reachable.
          skipped: skipped.map((s) => ({ type: s.type, result: s.result })),
          nextTool: "rks_refine_apply",
          guidance: allInapplicable
            ? "Every refinement was unactionable, so nothing was learned about the story itself. " +
              "This does NOT count toward the consecutive-no-op streak and must NOT be reported as " +
              "a no-op. Fix the named cause in the payload and apply again, or continue the run."
            :
            "Do NOT re-plan the story unchanged — that input cannot produce a different outcome. " +
            "Each entry in `skipped` names why that refinement did nothing; fix the cause and apply " +
            "again. A second consecutive no-op escalates the run, at which point abort with " +
            "rks_exec_abort and hand back to a human.",
        },
        // DELIBERATELY ABSENT: `requiredNext: rks_plan`. Telling the caller to re-plan an input we did
        // not change IS the infinite loop. Its absence is the fix.
      };
    }

    // Companion to R1.3e: set phase=arch-approved for amendments so the
    // Build Governor's refine→re-plan flow works under the v2 model.
    // backlog.fix.refine-apply-stamps-arch-approved: only for a story that was planned, executing or
    // executed and is approved as it now reads (or has no verdict). With any other verdict, or
    // content ARCH did not approve, it goes to `ready` for a new /arch. Every other phase is kept.
    if (frontmatter.trim() === "" && !asRead.hasBlock) {
      // No refinement added a field to a note with no frontmatter: write it without a block.
      frontmatter = null;
    } else {
      const parsedFm = parseFrontmatterMapping(frontmatter);
      if (!parsedFm) return refuseUnreadableNote(projectId, problemId, applied);
      // No refinement may add, change or remove an approval field or the phase.
      for (const key of [...ARCH_RESERVED_FIELDS, "phase"]) {
        if (Object.hasOwn(asRead.data, key)) parsedFm[key] = asRead.data[key];
        else delete parsedFm[key];
      }
      parsedFm.updated = Date.now();
      const dumpFrontmatter = () => yaml.dump(parsedFm, { lineWidth: -1, quotingType: '"', forceQuotes: true }).trim();
      if (EXEC_START_RESET_PHASES.includes(asRead.data.phase)) {
        const verdict = asRead.data.arch_verdict ?? null;
        const keepsApproval = verdict === null
          || (verdict === "approved" && matchesArchApproval(joinNoteFrontmatter(dumpFrontmatter(), body), problemId));
        if (keepsApproval) parsedFm.phase = "arch-approved";
        else parsedFm.phase = "ready";
      }
      frontmatter = dumpFrontmatter();
      intendedPhase = parsedFm.phase ?? null;
    }

    // ── backlog.fix.refine-prune-destroys-authored-create-blocks: AC7 ────────────────────────
    //
    // REFUSE BEFORE WRITING. If the prune removed an authored deliverable — a `// CREATE FILE:`
    // directive, a fence belonging to one, or an anchor group — the mutilated body is NOT
    // written and the call fails. An oversized note is recoverable; a destroyed one is not,
    // and the two field instances were destructive precisely because this path returned
    // ok:true and wrote anyway.
    if (pruneDestroyedAuthoredContent) {
      try {
        const collector = getTelemetryCollector();
        collector.emit("refine.apply", projectId, {
          problemId, appliedCount: applied.length, success: false, reason: "prune_destroyed_authored_content",
        });
      } catch (e) { /* telemetry is best-effort */ }
      return {
        ok: false,
        status: "prune_destroyed_authored_content",
        message:
          "The size-cap prune would have removed authored content from this note, so it was NOT written. " +
          `Removed: ${prunelossReport?.createDirectivesShed || 0} CREATE FILE directive(s), ` +
          `${prunelossReport?.fencesShed || 0} fence line(s), ${prunelossReport?.anchorsShed || 0} anchor group(s), ` +
          `${prunelossReport?.linesShed || 0} line(s) total. The note on disk is unchanged.`,
        escalation: {
          kind: "prune_destroyed_authored_content",
          shed: {
            createDirectivesShed: prunelossReport?.createDirectivesShed || 0,
            fencesShed: prunelossReport?.fencesShed || 0,
            anchorsShed: prunelossReport?.anchorsShed || 0,
            linesShed: prunelossReport?.linesShed || 0,
          },
          guidance:
            "Reduce the note's body size by moving prose into frontmatter (desc, targetFiles[].desc, " +
            "testRequirements) rather than letting the prune choose what to delete. Authored " +
            "CREATE FILE blocks and @@SEARCH anchors are deliverables and are never safe to shed.",
        },
      };
    }

    // Write back with modified frontmatter (editNote would lose frontmatter changes)
    const updatedContent = joinNoteFrontmatter(frontmatter, body);
    // backlog.fix.refine-apply-merges-frontmatter-fence-into-first-heading: REFUSE BEFORE WRITING.
    // The bytes about to hit disk must re-split into the intended frontmatter with the closing fence
    // on its own line; otherwise the note is left as it is and the call fails.
    const fenceCheck = checkNoteFenceIntegrity(updatedContent, frontmatter);
    if (!fenceCheck.ok) {
      return refuseCorruptNoteWrite(projectId, problemId, applied.length, fenceCheck.reason);
    }
    // backlog.fix.refine-apply-stamps-arch-approved: never overwrite a note someone else changed
    // during this apply (for example a verdict recorded meanwhile). There is no lock, so a write
    // between this check and the one below is still possible.
    let bytesNow = null;
    try { bytesNow = await fs.readFile(storyPath); } catch { /* vanished or unreadable */ }
    if (!bytesNow || !originalBytes.equals(bytesNow)) {
      return refuseNoteWrite(projectId, problemId, applied, {
        status: "note_changed_during_apply",
        message: "The note changed, or could not be read again, while refinements were being applied, so it was not written.",
      }, "note_changed_during_apply");
    }
    // EVIDENCE-BOUND REPORTING. The disk-fetch result used to carry a hardcoded
    // "story note unchanged" clause — a claim about the note, sourced from nothing that looked at
    // the note. It was false on every apply, because a disk-fetch forces isNoop false and the
    // write below always runs. Derived here from an actual comparison instead.
    const noteBodyChanged = body !== bodyAtRead;
    for (const entry of applied) {
      if (entry && entry.diskFetch) {
        entry.noteBodyChanged = noteBodyChanged;
        entry.result += noteBodyChanged
          ? " — story note body CHANGED by this apply"
          : " — story note body unchanged";
      }
    }
    try {
      await fs.writeFile(storyPath, updatedContent, "utf8");
    } catch (err) {
      let noteRestored = false;
      try {
        await fs.writeFile(storyPath, originalBytes);
        noteRestored = originalBytes.equals(await fs.readFile(storyPath));
      } catch { /* reported as noteRestored: false */ }
      return refuseNoteWrite(projectId, problemId, applied, {
        error: err?.message || String(err),
        noteRestored,
        message: noteRestored
          ? "Writing the note failed. Its original text was put back."
          : "Writing the note failed, and its original text could not be confirmed on disk. Check the note.",
      }, "note_write_failed");
    }

    // The response reports the phase read back from disk, never the one we meant to write.
    let phase = null;
    let phaseChanged = null;
    let phaseError = null;
    try {
      const written = readFirstFrontmatter(await fs.readFile(storyPath, "utf8"));
      if (!written) throw new Error("its frontmatter could not be parsed");
      phase = written.data.phase ?? null;
      phaseChanged = JSON.stringify(phase) !== JSON.stringify(asRead.data.phase ?? null);
      if (JSON.stringify(phase) !== JSON.stringify(intendedPhase)) {
        phaseError = `The note on disk has phase ${JSON.stringify(phase)}, but ${JSON.stringify(intendedPhase)} was written.`;
      }
    } catch (err) {
      phaseError = `The note was written, but its phase could not be read back: ${err?.message || String(err)}`;
    }

    // Emit telemetry
    try {
      const collector = getTelemetryCollector();
      collector.emit("refine.apply", projectId, {
        problemId,
        appliedCount: applied.length,
        success: true,
      });
    } catch (e) { /* telemetry is best-effort */ }

    return {
      ok: true,
      problemId: problemId,
      applied: applied,
      historyAppended: historyLines.length > 0,
      phase,
      phaseChanged,
      ...(targetFilesUpgradeSkipped ? { targetFilesUpgradeSkipped } : {}),
      ...(phaseError ? { phaseError } : {}),
      ...(outOfBandContextItems.length > 0 ? { outOfBandContext: outOfBandContextItems } : {}),
      // backlog.fix.hardcap-prune-destroys-authored-anchors: the size-cap outcome must reach the
      // CALLER, not only process.stderr. Nothing on this path reads the note back after writing,
      // so before this field the only record that a note had been mutilated was a stderr line no
      // MCP client ever sees — which is how a child project lost four authored anchors against an
      // ok:true result.
      ...(noteSizeOverflow ? { noteSizeOverflow } : {}),
      requiredNext: `rks_plan { "projectId": "${projectId}", "problemId": "${problemId}" }`,
    };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}
