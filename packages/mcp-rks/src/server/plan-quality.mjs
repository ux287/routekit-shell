import fs from 'fs';

/**
 * Check plan completeness using cheap heuristics
 * Compares acceptance criteria count vs plan step count
 */
// backlog.fix.planner-greenfield-body-synthesis
// ---------------------------------------------------------------------------------------------
// THE single shared answer to "is this step content a REAL file body, or prose/placeholder?".
// Before this existed, four load-bearing sites each rolled their own check and DISAGREED: the
// create-coverage gate counted any non-empty string as covered (so LLM prose passed as a real
// create and the loud structural failure was skipped), while the quality gate rejected that same
// prose — dumping the plan into a soft retry loop that could never converge. Greenfield builds
// failed 3x and never ran.
//
// DESIGN — CONSERVATIVE / FAIL-SAFE. A false negative here is far worse than a false positive:
// the coverage gate turns "not a real body" into an UNREFINABLE hard failure. So this returns
// TRUE (real body) by default and only returns FALSE for narrow, high-precision cases. When in
// doubt: TRUE.
//
// Returns FALSE for exactly three classes:
//   1. Empty / whitespace-only.
//   2. Placeholder-ONLY — a WHOLE-BODY test: after stripping comments and whitespace, nothing of
//      substance remains. This is deliberately NOT a substring match. A real 200-line component
//      that happens to contain `// TODO: handle divide-by-zero` is a REAL BODY. LLM-authored code
//      routinely carries TODO comments; treating an incidental TODO as "not a body" would hard-fail
//      correct work. Applies to ALL extensions — the whole-body rule (not the extension carve-out)
//      is what keeps a real README containing "replace this", or a real .yml containing
//      `# TODO: tune this`, classified as REAL.
//   3. Prose narration — but ONLY for code files, and only when the body contains NO code
//      punctuation at all AND reads like sentences ("create a Calculator component that handles
//      four operations..."). Non-code content (.md/.json/.html/.css/.yml/.txt/unknown) is exempt:
//      prose is a legitimate body there.
// ---------------------------------------------------------------------------------------------

// Extensions whose legitimate content is prose-shaped or declarative — never judged by rule 3.
const PROSE_EXEMPT_EXTS = new Set([
  "md", "markdown", "json", "html", "htm", "css", "scss", "sass", "less",
  "yml", "yaml", "txt", "xml", "svg", "toml", "ini", "csv", "env",
]);

// Extensions where `//` is a real comment (mirrors the historical allowsSlashComments list).
const SLASH_COMMENT_EXTS = new Set([
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "scss", "sass", "css", "less",
  "go", "java", "c", "cpp", "h", "hpp", "rs", "swift", "kt", "cs",
]);

function extOf(filePath) {
  const base = String(filePath || "").split("/").pop() || "";
  if (!base.includes(".")) return "";
  return base.split(".").pop().toLowerCase();
}

/** Strip comments so we can ask "is that ALL there is?" — the whole-body test for rule 2. */
function stripComments(content, ext) {
  let out = String(content);
  out = out.replace(/\/\*[\s\S]*?\*\//g, " ");          // /* block */
  if (SLASH_COMMENT_EXTS.has(ext) || !ext) {
    out = out.replace(/^\s*\/\/.*$/gm, " ");             // // line
  }
  if (!SLASH_COMMENT_EXTS.has(ext)) {
    out = out.replace(/^\s*#.*$/gm, " ");                // # line (yml, sh, ini, ...)
  }
  out = out.replace(/<!--[\s\S]*?-->/g, " ");            // <!-- html -->
  return out;
}

/**
 * Is `content` a real file body (vs prose/placeholder)? Conservative: TRUE unless clearly not.
 * @param {string} content
 * @param {string} [filePath] used only for extension-aware carve-outs
 * @returns {boolean}
 */
export function isSynthesizedBody(content, filePath) {
  if (typeof content !== "string") return false;
  // 1. Empty / whitespace-only.
  if (!content.trim()) return false;

  const ext = extOf(filePath);
  const stripped = stripComments(content, ext).trim();

  // 2. Placeholder-ONLY (whole-body). Nothing but comments/whitespace → not a body.
  if (!stripped) return false;
  // ...or the only substance left IS the placeholder vocabulary itself (e.g. a bare
  // "TODO: implement this" with no comment marker). Incidental placeholder text inside real
  // content survives this — that is the whole point.
  const substantive = stripped
    .replace(/^\s*(TODO|FIXME)\b.*$/gim, " ")
    .replace(/\b(placeholder text|integration logic)\b/gi, " ")
    .trim();
  if (!substantive) return false;

  // 3. Prose narration — code files only; non-code content is exempt (prose is valid there).
  if (ext && !PROSE_EXEMPT_EXTS.has(ext)) {
    const hasCodeShape =
      /[{}();=[\]<>]|=>|\b(function|const|let|var|import|export|class|return|def|fn|package|public|private)\b/.test(
        substantive,
      );
    const readsLikeNarration =
      /\b(create|implement|add|build|update|handle|render|define|write)\b[\s\S]{0,120}\b(component|function|file|module|class|method|test|logic|hook|page)\b/i.test(
        substantive,
      ) || /^[A-Z][^{};=()\n]{20,}\.\s*$/m.test(substantive);

    // A shapeless body that is just plain English sentences ("Create a Calculator.") is narration
    // too — the two patterns above miss short imperatives. Every clause here is required to keep
    // this from eating real code: it fires ONLY on a body with no code punctuation or keywords at
    // all, that starts with a capital, ends in sentence punctuation, and is short. Real source
    // that lacks ALL code shape is already vanishingly rare, and shapeless non-prose (a bare SQL
    // `SELECT * FROM users`, a fixture wordlist) has no terminal period and survives.
    const looksLikePlainSentences =
      substantive.length < 400 &&
      /^[A-Z]/.test(substantive) &&
      /[.!?]\s*$/.test(substantive) &&
      /\s/.test(substantive);

    if (!hasCodeShape && (readsLikeNarration || looksLikePlainSentences)) return false;
  }

  return true; // fail-safe default
}

export function checkPlanCompleteness(problemContent, plan) {
  if (!problemContent) {
    return { severity: 'ok', triggerSemanticCheck: false };
  }

  const criteriaCount = (problemContent.match(/- \[ \]/g) || []).length;
  const stepCount = plan.steps?.length || 0;

  // Rule 1: 1 step for 3+ criteria = likely incomplete
  if (criteriaCount >= 3 && stepCount <= 1) {
    return {
      severity: 'warning',
      triggerSemanticCheck: true,
      message: `Plan has ${stepCount} step(s) for ${criteriaCount} acceptance criteria`
    };
  }

  // Rule 2: Steps < criteria/2 = suspicious
  if (criteriaCount > 0 && stepCount < Math.ceil(criteriaCount / 2)) {
    return {
      severity: 'warning',
      triggerSemanticCheck: true,
      message: `Plan has ${stepCount} steps for ${criteriaCount} criteria - may be incomplete`
    };
  }

  return { severity: 'ok', triggerSemanticCheck: false };
}

import path from 'path';
import { createHash } from 'crypto';
import { builtinModules } from 'module';
import { readPackageDependencies, readPackageDependenciesForFile } from './planner-prompts.mjs';
import { findPatternOccurrences } from '../validation/search-replace.mjs';
import { readPlannerNote } from '../shared/planner-note.mjs';

/**
 * Compute SHA256 hash of plan for integrity verification
 */
export function computePlanHash(plan) {
  const content = typeof plan === 'string' ? plan : JSON.stringify(plan);
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Normalize whitespace and decorative character runs for comparison:
 * - convert CRLF to LF
 * - collapse runs of 3+ identical non-alphanumeric, non-whitespace chars (e.g. ───, ===, ---)
 * - collapse runs of whitespace within lines to single space
 * - trim lines and remove leading/trailing blank lines
 */
function normalizeWhitespace(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\r\n/g, '\n')
    .replace(/([^\w\s])\1{2,}/g, '$1$1$1')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .join('\n')
    .replace(/\n+/g, '\n')
    .trim();
}

/**
 * Aggressively collapse ALL whitespace (including newlines) to single spaces.
 * Used as a final fallback when the LLM reformats single-line code as multi-line
 * (or vice versa) in search_replace patterns.
 */
function flattenWhitespace(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Find the closest matching region in file content for a search pattern.
 * Uses first-line matching to locate the approximate area, then returns
 * surrounding context lines so the planner can see what the file actually contains.
 *
 * @param {string} content - Full file content
 * @param {string} search - The search pattern that wasn't found
 * @returns {string|null} The closest matching region, or null if nothing is close
 */
function findClosestMatch(content, search) {
  if (!content || !search) return null;

  const contentLines = content.split('\n');
  const searchLines = search.split('\n');
  const firstSearchLine = (searchLines[0] || '').trim();
  if (!firstSearchLine) return null;

  // Try progressively shorter prefixes of the first line to find a near-match
  let bestIdx = -1;
  const minLen = Math.min(20, firstSearchLine.length);
  for (let len = firstSearchLine.length; len >= minLen; len -= 5) {
    const prefix = firstSearchLine.slice(0, len);
    bestIdx = contentLines.findIndex(l => l.includes(prefix));
    if (bestIdx >= 0) break;
  }

  // Fallback: try matching any search line (not just the first)
  if (bestIdx < 0) {
    for (const sl of searchLines) {
      const trimmed = sl.trim();
      if (trimmed.length < 10) continue;
      bestIdx = contentLines.findIndex(l => l.includes(trimmed));
      if (bestIdx >= 0) break;
    }
  }

  if (bestIdx < 0) return null;

  // Return context around the match (same number of lines as the search pattern + padding)
  const contextSize = Math.max(searchLines.length + 2, 5);
  const start = Math.max(0, bestIdx - 1);
  const end = Math.min(contentLines.length, start + contextSize);
  return contentLines.slice(start, end).join('\n');
}

/**
 * Find the 0-indexed line number where a search pattern starts in content.
 * Returns -1 if not found. Falls back to normalized-whitespace matching.
 */
function findLineIndex(content, search) {
  if (!content || !search) return -1;
  // Exact tier: the SHARED matcher, so the overlap check locates an edit where the applier
  // applies it (the first COUNTED occurrence), never at a raw containment hit the matcher
  // discounted (backlog.fix.plan-ready-pattern-unique-indentation-and-locations).
  const found = findPatternOccurrences(content, search);
  if (found.count >= 1) return found.lines[0] - 1;
  // Fallback: normalized match
  const normContent = normalizeWhitespace(content);
  const normSearch = normalizeWhitespace(search);
  const normIdx = normContent.indexOf(normSearch);
  if (normIdx === -1) return -1;
  return normContent.slice(0, normIdx).split('\n').length - 1;
}

/**
 * Count non-overlapping occurrences of search in text
 */
function countOccurrences(text, search) {
  if (!search) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = text.indexOf(search, pos);
    if (idx === -1) break;
    count++;
    pos = idx + search.length;
  }
  return count;
}

/**
 * LLM-based semantic coverage check
 * Only called when heuristics flag a concern
 */
export async function semanticCoverageCheck(problemContent, plan, llmCall) {
  const stepsText = (plan.steps || [])
    .map((s, i) => `${i + 1}. ${s.title}: ${s.description || ''}`)
    .join('\n');

  const prompt = `You are validating whether a generated plan addresses its requirements.

## Problem Statement & Acceptance Criteria
${problemContent}

## Generated Plan Steps
${stepsText}

## Task
Score this plan's completeness from 1-5:
- 5: All acceptance criteria clearly addressed by plan steps
- 4: Most criteria covered, minor gaps
- 3: Partial coverage, some criteria unaddressed
- 2: Significant gaps, plan misses key requirements
- 1: Plan does not address the problem or is severely incomplete

Return JSON only:
{"score": <1-5>, "reasoning": "<brief explanation>", "missingCriteria": ["<criterion not covered>"], "suggestion": "add_detail" | "acceptable"}`;

  try {
    if (typeof llmCall !== 'function') {
      throw new Error('No llmCall provided');
    }

    const result = await llmCall(prompt);
    const score = typeof result?.score === 'number' ? result.score : null;

    if (score === null) {
      return { severity: 'warning', message: 'LLM returned unexpected format' };
    }

    if (score <= 2) {
      return {
        severity: 'error',
        message: `Plan completeness score: ${score}/5 - ${result.reasoning || ''}`,
        missingCriteria: result.missingCriteria || [],
        suggestion: result.suggestion || 'add_detail'
      };
    }

    if (score === 3) {
      return {
        severity: 'warning',
        message: `Plan completeness score: ${score}/5 - ${result.reasoning || ''}`,
        missingCriteria: result.missingCriteria || []
      };
    }

    return { severity: 'ok' };
  } catch (err) {
    return {
      severity: 'warning',
      message: `LLM semantic check unavailable: ${err?.message || 'error'}`
    };
  }
}

/**
 * Extract export names from JavaScript source
 */
function extractExports(source) {
  const exports = [];
  // export function name
  const funcMatches = source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g);
  for (const m of funcMatches) exports.push(m[1]);
  // export const/let/var name
  const varMatches = source.matchAll(/export\s+(?:const|let|var)\s+(\w+)/g);
  for (const m of varMatches) exports.push(m[1]);
  // export { name1, name2 }
  const namedMatches = source.matchAll(/export\s*\{([^}]+)\}/g);
  for (const m of namedMatches) {
    const names = m[1].split(',').map(n => n.trim().split(/\s+as\s+/)[0].trim());
    exports.push(...names.filter(Boolean));
  }
  return exports;
}

/**
 * Extract import module names from JavaScript source
 */
function extractImports(source) {
  const imports = [];
  const matches = source.matchAll(/import\s+.*?\s+from\s+['"]([^'"]+)['"]/g);
  for (const m of matches) imports.push(m[1]);
  return imports;
}

/**
 * Given a story's meta + declared targetFiles, return the set of target paths explicitly
 * authorized for a full-file rewrite. Two per-target sources (never plan-wide):
 *  - `storyMeta.destructiveRewriteFiles` — a list set by the `acknowledge_destructive_rewrite`
 *    refinement (story-level field, but scoped to the listed paths).
 *  - a declared targetFile flagged `rewrite: true`.
 */
export function computeAuthorizedRewriteFiles(storyMeta, targetFiles) {
  const authorized = new Set();
  const list = storyMeta?.destructiveRewriteFiles;
  if (Array.isArray(list)) {
    for (const p of list) if (typeof p === 'string') authorized.add(p);
  }
  const tfs = Array.isArray(targetFiles) ? targetFiles : [];
  for (const tf of tfs) {
    if (tf && typeof tf === 'object' && tf.rewrite === true && typeof tf.path === 'string') {
      authorized.add(tf.path);
    }
  }
  return authorized;
}

/**
 * The paths a current planner note authorizes for a full-file rewrite (acknowledge_destructive_rewrite
 * on an approved story). Empty when there is no project root, no story id, or the note is stale.
 */
export function plannerNoteRewriteFiles(projectRoot, storyId) {
  if (!projectRoot || typeof storyId !== 'string' || !storyId) return [];
  const note = readPlannerNote(projectRoot, storyId);
  if (note.stale) return [];
  return note.items.filter((i) => i.kind === 'destructive-rewrite').map((i) => i.path);
}

/**
 * Check for destructive edit_file on large existing files.
 * `authorizedRewriteFiles` (a Set of paths) exempts specific targets that the story has
 * explicitly authorized as full-file rewrites — the exemption is per-target, never plan-wide.
 */
export function checkDestructiveEdit(projectRoot, step, authorizedRewriteFiles = new Set()) {
  if (step.action !== 'edit_file') return [];

  const target = step.path || step.target;
  if (!target) return [];

  const absPath = path.join(projectRoot, target);
  if (!fs.existsSync(absPath)) return []; // New file is fine

  const original = fs.readFileSync(absPath, 'utf8');
  const originalLines = original.split('\n').length;

  // Files >100 lines MUST use search_replace — UNLESS this specific target is a
  // story-authorized full-file rewrite (acknowledge_destructive_rewrite refinement, or a
  // targetFile flagged rewrite:true). Authorization is per-target; an un-authorized large
  // edit_file still ERRORs exactly as before.
  if (originalLines > 100) {
    const authorized = authorizedRewriteFiles instanceof Set
      ? authorizedRewriteFiles.has(target)
      : Array.isArray(authorizedRewriteFiles) && authorizedRewriteFiles.includes(target);
    if (authorized) return []; // authorized rewrite — allow the large edit_file
    return [{
      check: 'destructive_edit',
      severity: 'error',
      file: target,
      message: `edit_file would replace ${originalLines}-line file. Use search_replace instead.`,
      suggestion: 'Break change into targeted search_replace edits, or authorize a full-file rewrite for this target with the acknowledge_destructive_rewrite refinement.'
    }];
  }

  // Files 50-100 lines: warning
  if (originalLines > 50) {
    return [{
      check: 'large_edit',
      severity: 'warning',
      file: target,
      message: `edit_file on ${originalLines}-line file. Consider search_replace for safer edits.`
    }];
  }

  return [];
}

/**
 * Check for missing exports/imports in replacement content
 */
function checkSemanticPreservation(projectRoot, step) {
  if (step.action !== 'edit_file') return [];

  const target = step.path || step.target;
  if (!target) return [];

  const absPath = path.join(projectRoot, target);
  if (!fs.existsSync(absPath)) return [];

  const original = fs.readFileSync(absPath, 'utf8');
  const warnings = [];

  const originalExports = extractExports(original);
  const newExports = extractExports(step.content || '');
  const missingExports = originalExports.filter(e => !newExports.includes(e));

  if (missingExports.length > 0) {
    warnings.push({
      check: 'missing_exports',
      severity: 'warning',
      file: target,
      message: `Would remove exports: ${missingExports.join(', ')}`
    });
  }

  const originalImports = extractImports(original);
  const newImports = extractImports(step.content || '');
  const missingImports = originalImports.filter(i => !newImports.includes(i));

  if (missingImports.length > 0) {
    warnings.push({
      check: 'missing_imports',
      severity: 'warning',
      file: target,
      message: `Would remove imports: ${missingImports.join(', ')}`
    });
  }

  return warnings;
}

/**
 * Check if plan modifying code lacks test coverage (Layer 2)
 * Skips check when story has a linked testStory (paired story pattern).
 */
function checkTestCoverage(plan, { testStory } = {}) {
  if (testStory) return []; // Paired story — tests come in the linked test story
  const codeSteps = (plan.steps || []).filter(s => {
    const target = s.path || s.target;
    return target && !target.includes('.test.') && !target.includes('/tests/') &&
      (target.endsWith('.js') || target.endsWith('.mjs') || target.endsWith('.ts'));
  });

  const testSteps = (plan.steps || []).filter(s => {
    const target = s.path || s.target;
    return target && (target.includes('.test.') || target.includes('/tests/'));
  });

  if (codeSteps.length > 0 && testSteps.length === 0) {
    return [{
      check: 'no_test_coverage',
      severity: 'warning',
      message: `Plan modifies ${codeSteps.length} code file(s) but includes no test files`,
      suggestion: 'Consider adding test files to verify new functionality'
    }];
  }

  return [];
}

/**
 * Check that search_replace patterns exist in target files
 */
function checkSearchReplacePatterns(projectRoot, step, createdPaths) {
  if (step.action !== 'search_replace') return [];

  const target = step.path;
  if (!target) return [];

  // Same-plan-created-path exemption (N2 Option 1): a search_replace on a path a
  // create_file step in this plan will produce won't exist on disk until apply.
  if (createdPaths && createdPaths.has(target)) return [];

  const absPath = path.join(projectRoot, target);
  if (!fs.existsSync(absPath)) {
    return [{
      check: 'target_file_not_found',
      severity: 'error',
      file: target,
      message: `Target file not found: ${target}`,
      suggestion: 'Verify file path in backlog story ## Target Files section'
    }];
  }

  const content = fs.readFileSync(absPath, 'utf8');
  const errors = [];

  // Attempt exact match first to preserve sensitivity to whitespace/newlines.
  // If the exact pattern is not found, fall back to the existing normalized-whitespace check.
  for (const editItem of step.edits || []) {
    const search = editItem?.search || "";
    if (!search) continue;

    // First try an exact (verbatim) match in the file content
    if (countOccurrences(content, search) === 0) {
      // Fallback: try normalized whitespace match
      const normContent = normalizeWhitespace(content);
      const normSearch = normalizeWhitespace(search);
      if (countOccurrences(normContent, normSearch) === 0) {
        // Final fallback: collapse all whitespace (handles LLM reformatting
        // single-line code as multi-line in search_replace patterns)
        const flatContent = flattenWhitespace(content);
        const flatSearch = flattenWhitespace(search);
        if (countOccurrences(flatContent, flatSearch) === 0) {
          // Find closest matching region to help planner self-correct on retry
          const closest = findClosestMatch(content, search);
          errors.push({
            check: 'search_pattern_not_found',
            severity: 'error',
            file: target,
            message: `Search pattern not found (exact or normalized): ${search.slice(0, 200)}`,
            closest_match: closest || '',
          });
        }
      }
    }
  }

  for (const edit of step.edits || []) {
    if (!edit.search) continue;

    if (edit.search && !content.includes(edit.search)) {
      // try normalized whitespace match
      const normalizedContent = normalizeWhitespace(content);
      const normalizedSearch = normalizeWhitespace(edit.search);
      if (normalizedSearch && normalizedContent.includes(normalizedSearch)) {
        errors.push({
          check: 'search_pattern_whitespace_mismatch',
          severity: 'error',
          file: target,
          message: `Search pattern not found due to whitespace mismatch in ${target}`,
          patternPreview: edit.search.slice(0, 80) + (edit.search.length > 80 ? '...' : ''),
          suggestion: 'Adjust search pattern whitespace to match file; planner may have hallucinated indentation'
        });
        continue;
      }

      // Final fallback: collapse all whitespace (handles multi-line vs single-line)
      const flatContent = flattenWhitespace(content);
      const flatSearch = flattenWhitespace(edit.search);
      if (flatSearch && flatContent.includes(flatSearch)) {
        // Flattened match found — this is a formatting difference, not a missing pattern.
        // Downgrade to warning instead of blocking error.
        continue;
      }

      errors.push({
        check: 'search_pattern_not_found',
        severity: 'error',
        file: target,
        message: `Search pattern not found in ${target}`,
        patternPreview: edit.search.slice(0, 80) + (edit.search.length > 80 ? '...' : ''),
        suggestion: 'Update backlog story with correct search pattern from actual file content'
      });
      continue;
    }

    // exact match found - check for ambiguity (multiple matches). The SHARED matcher, so
    // rks_plan_review agrees with plan_ready, the reviewer, the plan-step validator, rks_refine
    // and the exec applier (backlog.fix.plan-ready-pattern-unique-indentation-and-locations).
    const occurrenceResult = findPatternOccurrences(content, edit.search);
    const occurrences = occurrenceResult.count;
    if (occurrences > 1) {
      errors.push({
        check: 'search_pattern_ambiguous',
        severity: 'error',
        file: target,
        message: `Search pattern matches ${occurrences} times in ${target} (lines ${occurrenceResult.lines.join(', ')}) - ambiguous`,
        matchLines: occurrenceResult.lines,
        patternPreview: edit.search.slice(0, 80) + (edit.search.length > 80 ? '...' : ''),
        suggestion: 'Make search pattern more specific to target only one location'
      });
    }
  }

  return errors;
}

/**
 * Validate a create_file step: non-empty content, path set, warn if file already exists.
 */
function checkCreateFileStep(projectRoot, step) {
  const issues = [];
  const target = step.path || step.target;

  if (!target) {
    issues.push({
      check: 'create_file_missing_path',
      severity: 'error',
      message: 'create_file step is missing path/target',
    });
  }

  if (!step.content || !String(step.content).trim()) {
    issues.push({
      check: 'create_file_empty_content',
      severity: 'error',
      message: `create_file step for "${target}" has empty or missing content`,
      target,
    });
  }

  if (target && projectRoot && fs.existsSync(path.join(projectRoot, target))) {
    issues.push({
      check: 'create_file_already_exists',
      severity: 'error',
      message: `create_file target "${target}" already exists on disk — use search_replace instead`,
      target,
    });
  }

  return issues;
}

/**
 * Detect RAG truncation markers in plan step content.
 * When the planner reads large files via RAG, truncated content arrives as
 * "// ... (N lines omitted) ..." markers. If these get copied verbatim into
 * create_file or search_replace steps, exec writes syntactically broken files.
 */
function checkTruncatedContent(step) {
  const TRUNCATION_RE = /\/\/ \.\.\. \(\d+ lines omitted\) \.\.\./;
  const issues = [];
  const target = step.path || step.target;

  if (step.action === 'create_file') {
    const content = step.content ? String(step.content) : '';
    if (TRUNCATION_RE.test(content)) {
      issues.push({
        check: 'truncated_content',
        type: 'truncated_content',
        severity: 'error',
        step: step.action,
        file: target,
        message: `create_file step for "${target}" contains a RAG truncation marker — file content was incomplete at plan time. Re-plan after RAG re-embed or use a smaller target.`,
      });
    }
  }

  if (step.action === 'search_replace') {
    for (const editItem of step.edits || []) {
      const replace = editItem.replace ? String(editItem.replace) : '';
      if (TRUNCATION_RE.test(replace)) {
        issues.push({
          check: 'truncated_content',
          type: 'truncated_content',
          severity: 'error',
          step: step.action,
          file: target,
          message: `search_replace step for "${target}" contains a RAG truncation marker in replace content — content was incomplete at plan time. Re-plan after RAG re-embed.`,
        });
        break; // one error per step is sufficient
      }
    }
  }

  return issues;
}

/**
 * Assert that no create_file step targets a file whose targetFile entry has op:edit.
 * When RAG context is missing or truncated, the planner may default to create_file
 * for an existing file — which would destructively overwrite it.
 *
 * Returns ALL violations so the caller can filter them all out in one pass.
 *
 * @param {Array} steps - Plan steps (each with action and path/target)
 * @param {Array} targetFiles - Story targetFiles from frontmatter (objects with path + op)
 * @returns {Array<{ type: 'op_mismatch', step, targetFile, message }>} Array of violations (empty if none)
 */
export function checkOpMatch(steps, targetFiles) {
  if (!Array.isArray(steps) || !Array.isArray(targetFiles)) return [];
  const violations = [];
  for (const step of steps) {
    if (step.action !== 'create_file') continue;
    const stepPath = step.path || step.target;
    if (!stepPath) continue;
    const targetFile = targetFiles.find(tf => {
      const tfPath = typeof tf === 'string' ? tf : tf?.path;
      return tfPath === stepPath;
    });
    if (targetFile && typeof targetFile === 'object' && targetFile.op === 'edit') {
      violations.push({
        type: 'op_mismatch',
        step,
        targetFile,
        message: `create_file generated for op:edit target "${stepPath}" — use search_replace instead`,
      });
    }
  }
  return violations;
}

/**
 * Detect overlapping or dependent search_replace edit regions on the same file.
 *
 * Two failure modes are checked for each pair of search_replace edits from
 * different steps that target the same file:
 *
 * (a) Dependent-output overlap: the REPLACE of edit A (normalized) contains a
 *     30+ char substring that appears in the SEARCH of edit B — meaning edit B
 *     searches for code that edit A would create, violating the DEPENDENT CHAINS rule.
 *
 * (b) Adjacent/overlapping line ranges: the two edits' SEARCH regions are within
 *     3 lines of each other (or overlap) on the current file — sequential edits to
 *     the same structural region risk producing invalid intermediate state.
 *
 * @param {object} plan - Plan object with steps array
 * @param {string} [projectRoot] - Project root for reading files (needed for check b)
 * @returns {Array<{check, severity, file, message, suggestion}>}
 */
export function checkOverlappingEditRegions(plan, projectRoot) {
  const issues = [];
  const steps = plan.steps || [];

  // Collect all search_replace edits in order, grouped by file path
  const editsByFile = {};
  for (let si = 0; si < steps.length; si++) {
    const step = steps[si];
    if (step.action !== 'search_replace') continue;
    const filePath = step.path;
    if (!filePath) continue;
    if (!editsByFile[filePath]) editsByFile[filePath] = [];
    for (const edit of step.edits || []) {
      // A pure deletion (REPLACE === "") still edits its region, so it takes part in both
      // checks. Only a missing/empty SEARCH or a non-string REPLACE is skipped.
      if (typeof edit.search !== "string" || edit.search.length === 0 || typeof edit.replace !== "string") continue;
      editsByFile[filePath].push({
        stepIdx: si,
        stepOrder: step.order || si + 1,
        stepTitle: step.title || `Step ${si + 1}`,
        search: edit.search,
        replace: edit.replace,
      });
    }
  }

  for (const [filePath, edits] of Object.entries(editsByFile)) {
    if (edits.length < 2) continue;

    // Read file content for line-range estimation (check b)
    let fileContent = null;
    if (projectRoot) {
      const absPath = path.join(projectRoot, filePath);
      if (fs.existsSync(absPath)) {
        try { fileContent = fs.readFileSync(absPath, 'utf8'); } catch { /* skip line-range check */ }
      }
    }

    for (let i = 0; i < edits.length; i++) {
      for (let j = i + 1; j < edits.length; j++) {
        const a = edits[i];
        const b = edits[j];
        if (a.stepIdx === b.stepIdx) continue; // same-step edits are applied atomically

        // (a) Dependent-output overlap: does normalized REPLACE(a) contain a
        //     30+ char substring that appears in normalized SEARCH(b)?
        //     Guard: only flag when SEARCH(b) is NOT found in the current file —
        //     if SEARCH(b) already exists on disk, edit B is independent of A
        //     regardless of shared patterns (common Tailwind/JSX snippets etc.).
        const normReplace = normalizeWhitespace(a.replace);
        const normSearch = normalizeWhitespace(b.search);
        const MIN_OVERLAP = 30;
        let dependentMatch = false;
        for (let k = 0; k <= normReplace.length - MIN_OVERLAP; k++) {
          const sub = normReplace.slice(k, k + MIN_OVERLAP);
          if (sub.trim().length >= MIN_OVERLAP - 5 && normSearch.includes(sub)) {
            dependentMatch = true;
            break;
          }
        }
        if (dependentMatch) {
          // If the file is readable and SEARCH(b) is found in it, B is independent — skip.
          if (fileContent) {
            const searchFoundInFile =
              countOccurrences(fileContent, b.search) > 0 ||
              countOccurrences(normalizeWhitespace(fileContent), normSearch) > 0;
            if (searchFoundInFile) {
              dependentMatch = false;
            }
          }
        }
        if (dependentMatch) {
          issues.push({
            check: 'overlapping_edit_regions',
            severity: 'error',
            file: filePath,
            message: `Steps "${a.stepTitle}" (step ${a.stepOrder}) and "${b.stepTitle}" (step ${b.stepOrder}) have dependent edit regions on "${filePath}": the REPLACE of step ${a.stepOrder} contains text that appears in the SEARCH of step ${b.stepOrder}. Step ${b.stepOrder} is searching for code that step ${a.stepOrder} would create — violating the DEPENDENT CHAINS rule.`,
            suggestion: `Merge the overlapping edits from steps ${a.stepOrder} and ${b.stepOrder} into a single search_replace covering the full affected region on "${filePath}".`,
          });
          continue; // report once per pair
        }

        // (b) Overlapping line ranges only (gap < 0).
        // Adjacent sections (gap >= 0) are legitimate independent replacements —
        // only actual overlap (two edits targeting the same lines) is flagged.
        if (!fileContent) continue;
        const aLine = findLineIndex(fileContent, a.search);
        const bLine = findLineIndex(fileContent, b.search);
        if (aLine === -1 || bLine === -1) continue;

        const aLen = a.search.split('\n').length;
        const bLen = b.search.split('\n').length;
        // Determine which edit region comes first in the file
        const [firstLine, firstLen, secondLine] = aLine <= bLine
          ? [aLine, aLen, bLine]
          : [bLine, bLen, aLine];
        const gap = secondLine - (firstLine + firstLen); // negative = overlap

        if (gap < 0) {
          issues.push({
            check: 'overlapping_edit_regions',
            severity: 'error',
            file: filePath,
            message: `Steps "${a.stepTitle}" (step ${a.stepOrder}) and "${b.stepTitle}" (step ${b.stepOrder}) have overlapping edit regions on "${filePath}" (overlap: ${Math.abs(gap)} line(s)). Sequential edits to the same structural region will produce invalid intermediate file state.`,
            suggestion: `Merge the overlapping edits from steps ${a.stepOrder} and ${b.stepOrder} into a single search_replace covering the full affected region on "${filePath}".`,
          });
        }
      }
    }
  }

  return issues;
}

/**
 * Review a plan for quality issues
 */
// ── Import grounding (backlog.fix.planner-ground-imports-in-package-json) ──────────
// The planner sometimes generates imports from ecosystem CONVENTION (what a stack "usually"
// has) rather than the project's ACTUAL declared dependencies — e.g. emitting
// `import userEvent from '@testing-library/user-event'` when only @testing-library/react is
// declared. That import fails module resolution at exec (0 tests run). This check flags any
// generated import whose base package is neither declared in package.json (deps + devDeps),
// a Node built-in, a relative/local path, nor covered by an explicit dependency-add step in
// the same plan.

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Resolve an import specifier to its base package name.
 *  '@scope/name/sub' -> '@scope/name'; 'lodash/merge' -> 'lodash'. */
function basePackageName(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split('/')[0];
}

/** True for Node core modules ('fs', 'path', 'node:fs', 'stream/promises', ...). */
function isBuiltinModule(spec) {
  if (spec.startsWith('node:')) return true;
  return builtinModules.includes(spec.split('/')[0]);
}

/** Strip a version suffix from an install token: 'pkg@1.2.3' -> 'pkg', '@scope/pkg@1' -> '@scope/pkg'. */
function stripVersionSpec(tok) {
  if (tok.startsWith('@')) {
    const at = tok.indexOf('@', 1);
    return at === -1 ? tok : tok.slice(0, at);
  }
  const at = tok.indexOf('@');
  return at === -1 ? tok : tok.slice(0, at);
}

/**
 * True when `spec` could syntactically BE a module specifier.
 *
 * backlog.fix.import-specifier-extraction-overcaptures. The extractor scans raw
 * step content, including prose in `create_file` steps, so a match can capture a
 * quoted string that is not a specifier at all — a field report from a child
 * project had `import_not_declared` raised against the two-character package
 * `", "`, which blocked its story with `failureClass: output_invalid`.
 *
 * This NARROWS the check; it must never blind it. An over-strict predicate is the
 * worse failure: `reviewPlan` would report `ok` and a genuinely undeclared import
 * would surface at exec instead. So it rejects only what could not be a specifier,
 * and does not police package naming.
 */
function isValidModuleSpecifier(spec) {
  const s = String(spec || '');
  if (!s) return false;

  // 1. Whitespace or a comma. This is the clause that kills the `, ` capture.
  if (/[\s,]/.test(s)) return false;

  // 2. Relative, absolute and node:-prefixed forms pass through untouched —
  //    checkImportGrounding already decides these, and the guard must not take
  //    over that call site's skip decisions.
  if (s.startsWith('.') || s.startsWith('/') || s.startsWith('node:')) return true;

  // 3. The base segment must satisfy the npm name grammar. Dots (`chart.js`,
  //    `lodash.merge`) and uppercase (legacy names) are LEGAL and must not be
  //    rejected. Reuses basePackageName rather than re-implementing @scope/name.
  //
  //    A bare `@`-prefixed path alias (`@/components/Button`, base `@/components`)
  //    and a scope-only specifier (`@foo`) both fail here and are dropped. That is
  //    deliberate: neither is installable, so the finding's own prescribed remedy —
  //    declare it or emit a dependency-add step — cannot be performed, which makes
  //    it a false positive of the same family this guard closes. A protocol-prefixed
  //    specifier (`https://cdn.example/x.js`, base `https:`) is dropped for the same
  //    reason and with the same justification.
  const base = basePackageName(s);
  if (!/^(?:@[A-Za-z0-9\-~][A-Za-z0-9\-._~]*\/)?[A-Za-z0-9\-~][A-Za-z0-9\-._~]*$/.test(base)) return false;

  // 4. Any subpath is a `/`-delimited sequence of non-empty segments, and may
  //    carry a file extension: react-dom/client, some-pkg/dist/style.css.
  const subpath = s.slice(base.length);
  if (subpath && !/^(?:\/[^/]+)+$/.test(subpath)) return false;

  return true;
}

/** Extract all imported module specifiers from a source string (ESM import, dynamic import, require). */
function extractImportedSpecifiers(content) {
  const specs = new Set();
  const text = String(content || '');
  const patterns = [
    /\bimport\s+(?:[\w*{}\s,]+\s+from\s+)?['"]([^'"]+)['"]/g, // import x from 'p' | import {a} from 'p' | import 'p'
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,                 // dynamic import('p')
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,                // require('p')
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) specs.add(m[1]);
  }
  return [...specs].filter(isValidModuleSpecifier);
}

/**
 * Collect packages the plan explicitly adds — via an install run_command or a package.json edit.
 *
 * backlog.fix.dependency-add-contract-executable: EXPORTED, because exec's scope guards need it too.
 * The exemption that lets an `npm install` step's manifest writes through the scope guard must key on
 * THE PLAN STEP — "does this plan genuinely add a dependency?" — and never on the filename. Keying on
 * the filename would let any plan silently rewrite package.json and be waved through, which is a hole
 * in a guard whose whole job is to catch exactly that.
 *
 * One rule, one implementation, used by the quality gate AND by both exec guards. There were already
 * three copies of the scope set-difference in this codebase and two of them disagreed; a fourth was
 * not the answer.
 */
export function collectDependencyAdditions(plan) {
  const added = new Set();
  let pkgJsonContent = '';
  for (const step of plan.steps || []) {
    if (step.action === 'run_command') {
      const cmd = String(step.command || step.cmd || '');
      const m = cmd.match(/\b(?:npm\s+(?:install|i|add)|yarn\s+add|pnpm\s+(?:install|add)|bun\s+add)\b(.*)/);
      if (m) {
        for (const tok of m[1].split(/\s+/)) {
          const t = tok.trim();
          if (!t || t.startsWith('-')) continue;
          added.add(stripVersionSpec(t));
        }
      }
    }
    const target = step.path || step.target;
    if (target && /(^|\/)package\.json$/.test(target)) {
      if (step.action === 'create_file') pkgJsonContent += '\n' + String(step.content || '');
      if (step.action === 'search_replace') {
        for (const e of step.edits || []) pkgJsonContent += '\n' + String(e.replace || '');
      }
    }
  }
  return { added, pkgJsonContent };
}

/**
 * backlog.fix.dependency-add-contract-executable: does this plan add a dependency, and which ones?
 *
 * `collectDependencyAdditions` returns `{ added, pkgJsonContent }` and parses package.json edits into
 * a separate blob — awkward for callers that just want "the set of packages this plan declares it is
 * adding". This is that set: install-command packages, PLUS any dependency key introduced by a
 * package.json create/edit step. It is the ONE predicate both exec scope guards and the
 * redundant-add check key on, so a plan step — never a filename — decides the exemption.
 */
export function planDependencyAdditions(plan) {
  const { added, pkgJsonContent } = collectDependencyAdditions(plan);
  const names = new Set(added);
  if (pkgJsonContent) {
    // Any bareword `"pkg": "range"` line an edited/created package.json introduces.
    const re = /["']([^"'\s]+)["']\s*:\s*["'][^"']+["']/g;
    let m;
    while ((m = re.exec(pkgJsonContent)) !== null) {
      const key = m[1];
      // Skip the manifest's own non-dependency keys.
      if (["name", "version", "description", "main", "type", "license", "author"].includes(key)) continue;
      if (key.includes("/") || /^[@a-z0-9._-]+$/i.test(key)) names.add(key);
    }
  }
  return names;
}

/** Flag generated imports of packages that are not declared in package.json and not add-covered. */
/**
 * backlog.fix.dependency-add-contract-executable: the OTHER direction — installing what is already
 * there.
 *
 * `checkImportGrounding` catches a plan that imports a package it never declared. This catches the
 * mirror image: a plan that "installs" a package package.json ALREADY declares. It happened — the
 * planner emitted package.json + package-lock.json edits to add a test dependency that was already
 * present, and exec's scope guard rolled the whole plan back.
 *
 * Both are the same illness: the plan is not reasoning about what is actually declared. The gate only
 * ever looked one way.
 */
function checkRedundantDependencyAdds(projectRoot, plan) {
  const issues = [];
  const added = planDependencyAdditions(plan);
  if (!added.size) return issues;

  const declared = readPackageDependencies(projectRoot);
  if (!declared || !Object.keys(declared).length) return issues;

  for (const pkg of added) {
    if (!Object.prototype.hasOwnProperty.call(declared, pkg)) continue;
    issues.push({
      check: 'redundant_dependency_add',
      type: 'redundant_dependency_add',
      severity: 'error',
      package: pkg,
      message:
        `The plan adds "${pkg}" as a dependency, but package.json already declares it ` +
        `(${declared[pkg]}). Installing an already-declared package rewrites package.json and the ` +
        `lockfile for no reason — and those rewrites will trip exec's scope guard and roll the whole ` +
        `plan back. Drop the dependency-add step; the package is already available to import.`,
      suggestion: 'remove_redundant_dependency_add',
    });
  }
  return issues;
}

function checkImportGrounding(projectRoot, plan) {
  const issues = [];
  if (!projectRoot) return issues;
  const additions = collectDependencyAdditions(plan);
  // The declared set depends on WHICH file the import appears in, so it cannot be
  // computed once for the whole plan.
  const declaredCache = new Map();
  const declaredFor = (target) => {
    const key = target || "";
    if (!declaredCache.has(key)) {
      const d = readPackageDependenciesForFile(projectRoot, target);
      declaredCache.set(key, d ? new Set(Object.keys(d)) : null);
    }
    return declaredCache.get(key);
  };

  const seen = new Set(); // dedupe by target::base

  for (const step of plan.steps || []) {
    const target = step.path || step.target;
    const declared = declaredFor(target);
    if (!declared) continue; // no manifest above this file → safe no-op
    const contents = [];
    if (step.action === 'create_file') contents.push(String(step.content || ''));
    if (step.action === 'search_replace') {
      for (const e of step.edits || []) contents.push(String(e.replace || ''));
    }
    for (const content of contents) {
      for (const spec of extractImportedSpecifiers(content)) {
        if (spec.startsWith('.') || spec.startsWith('/')) continue; // relative / absolute-local
        if (isBuiltinModule(spec)) continue;
        const base = basePackageName(spec);
        if (declared.has(base)) continue;
        if (additions.added.has(base)) continue;
        if (additions.pkgJsonContent &&
          new RegExp(`["']${escapeRegExp(base)}["']`).test(additions.pkgJsonContent)) continue;
        const key = `${target}::${base}`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push({
          check: 'import_not_declared',
          type: 'import_not_declared',
          severity: 'error',
          file: target,
          package: base,
          specifier: spec,
          message: `Generated import of "${base}" (from \`${spec}\`) in "${target}" is not declared in package.json (dependencies or devDependencies), and the plan has no dependency-add step for it — this will fail module resolution at exec. Import only declared packages, or emit an explicit dependency-add step (npm install / package.json edit) in the same plan.`,
          suggestion: 'ground_imports',
        });
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------------------------
// backlog.fix.plan-review-per-file-block-count-shortfall
//
// rks_plan_review compared nothing between the story's per-file @@SEARCH blocks and the plan's
// edits: a plan that silently lost blocks for a file that still had OTHER steps passed ok:true.
// The check below is a gate that catches a dropped block whatever dropped it.
//
// The extractor is deliberately MODULE-LOCAL (no import from planner-context.mjs or
// reviewer.mjs): extractSearchReplaceBlocks reads only `### ` headings with exact-line markers
// (fails open on other forms) and suffix-matches labels in both directions (false blocking).
// Here:
//   - a marker line is one whose trimEnd() equals @@SEARCH / @@REPLACE / @@END (CRLF and
//     trailing spaces tolerated);
//   - fence lines (``` plus optional language tag) are treated as blank, so fenced markers read;
//   - a block's label is the NEAREST non-blank line above its @@SEARCH marker, and only that
//     line: a level 1-6 heading or a File:/Target: line, trimmed, with a leading File:/Target:
//     label stripped (case-insensitive). When that nearest line is the previous block's @@END
//     marker, the block continues that run and inherits its label (several blocks under one
//     heading); prose between blocks breaks the run;
//   - a block binds to a target ONLY on an exact match with a declared targetFiles path; a
//     basename or suffix form never binds — it is reported as unattributed, never a shortfall.
// Grammars this check does not evaluate (fenced SEARCH:/REPLACE: pairs, <<<<<<< SEARCH blocks,
// #### SEARCH/#### REPLACE heading-format pairs, Add after/before blocks) are detected by local
// patterns and REPORTED (unattributedBlocks + a non-blocking warning), each counted once.
// ---------------------------------------------------------------------------------------------

const AUTHORED_MARKER_SEARCH = '@@SEARCH';
const AUTHORED_MARKER_REPLACE = '@@REPLACE';
const AUTHORED_MARKER_END = '@@END';
const AUTHORED_FENCE_LINE = /^\s*```[\w.+-]*\s*$/;
const AUTHORED_FENCE_CLOSE = /^\s*```\s*$/;
const AUTHORED_HEADING_LINE = /^#{1,6}[ \t]+(.+)$/;
const AUTHORED_FILE_LABEL_LINE = /^\s*(?:File|Target)\s*:\s*(.+)$/i;
const AUTHORED_LABEL_PREFIX = /^\s*(?:File|Target)\s*:\s*/i;
const AUTHORED_EDIT_PREFIX = /^\s*(?:Edit|EDIT)\s*\d*\s*:?\s+/i;
const FENCED_PAIR_SEARCH_LINE = /^\s*SEARCH:\s*(```[\w.+-]*)?\s*$/i;
const FENCED_PAIR_REPLACE_LINE = /^\s*REPLACE:\s*(```[\w.+-]*)?\s*$/i;
const HEADING_PAIR_SEARCH_LINE = /^\s*#{2,6}\s*SEARCH\s*$/i;
const HEADING_PAIR_REPLACE_LINE = /^\s*#{2,6}\s*REPLACE\s*$/i;
const CONFLICT_SEARCH_LINE = /^<{7}\s*SEARCH\s*$/;
const CONFLICT_DIVIDER_LINE = /^={7}\s*$/;
const CONFLICT_REPLACE_LINE = /^>{7}\s*REPLACE\s*$/;
const ADD_ANCHOR_LINE = /Add\s+(after|following|before|preceding)\s+[`'"]?([^`'":\n]+)[`'"]?[^:\n]*:\s*$/i;

/** Distinct reason codes for unattributed-block warnings (one per category). */
export const UNATTRIBUTED_BLOCK_REASONS = Object.freeze({
  noLabel: 'no_label',
  labelNotDeclaredTarget: 'label_not_declared_target',
  declaredTargetNotEdit: 'declared_target_not_op_edit',
  fencedPair: 'fenced_search_replace_pair',
  headingFormatPair: 'heading_format_pair',
  addAfterBefore: 'add_after_before_block',
  conflictMarker: 'conflict_marker_block',
});

const UNATTRIBUTED_REASON_TEXT = {
  no_label: 'no heading or File:/Target: line directly above the @@SEARCH marker',
  label_not_declared_target: 'label is not exactly a declared targetFiles path (basename/suffix forms never bind)',
  declared_target_not_op_edit: 'label names a declared target that is neither op:edit nor op:create',
  fenced_search_replace_pair: 'fenced SEARCH:/REPLACE: pair - a grammar this check does not evaluate',
  heading_format_pair: '#### SEARCH / #### REPLACE heading-format pair - a grammar this check does not evaluate',
  add_after_before_block: 'Add after/before anchor block - a grammar this check does not evaluate',
  conflict_marker_block: '<<<<<<< SEARCH conflict-marker block - a grammar this check does not evaluate',
};

/** Index of the nearest non-blank line above `index` in `lines`, or -1. */
function nearestNonBlankIndexAbove(lines, index) {
  for (let k = index - 1; k >= 0; k--) {
    if (lines[k].trim() !== '') return k;
  }
  return -1;
}

/** Nearest non-blank line above `index` in `lines`, or null. */
function nearestNonBlankAbove(lines, index) {
  const k = nearestNonBlankIndexAbove(lines, index);
  return k >= 0 ? lines[k] : null;
}

/**
 * The refine-anchor provenance marker line (`<!-- rks:refine-anchor -->`) that refine's
 * add_search_pattern writes directly above each `### <file>` heading it injects. A marked identity
 * block is exempt from anchored_location_unedited. The marker is ordinary text, not a security
 * boundary, and authors do not write it (backlog.fix.identity-anchor-gate-verdicts-disagree): a
 * stale anchor is cleared by editing its location or deleting the identity block.
 */
const REFINE_ANCHOR_MARKER_LINE = /^\s*<!--\s*rks:refine-anchor\s*-->\s*$/;

/** Label of a label line (level 1-6 heading or File:/Target: line), File:/Target: stripped. */
function labelFromLine(line) {
  if (line === null || line === undefined) return null;
  const h = line.match(AUTHORED_HEADING_LINE);
  if (h) {
    const text = h[1].trim().replace(AUTHORED_LABEL_PREFIX, '').trim();
    return text || null;
  }
  const f = line.match(AUTHORED_FILE_LABEL_LINE);
  if (f) return f[1].trim() || null;
  return null;
}

/** Read a fenced block starting at (or after blank lines from) `start`. */
function readFencedBlock(rawLines, start, openerOnPreviousLine = false) {
  let k = start;
  if (!openerOnPreviousLine) {
    while (k < rawLines.length && rawLines[k].trim() === '') k++;
    if (k >= rawLines.length || !AUTHORED_FENCE_LINE.test(rawLines[k])) return null;
    k++;
  }
  const body = [];
  while (k < rawLines.length && !AUTHORED_FENCE_CLOSE.test(rawLines[k])) {
    body.push(rawLines[k]);
    k++;
  }
  if (k >= rawLines.length) return null;
  return { text: body.join('\n'), end: k };
}

/** Read a `<label line>` + fenced block pair element (SEARCH:/REPLACE: or #### SEARCH/REPLACE). */
function readLabelledFence(rawLines, start, labelRe) {
  let k = start;
  while (k < rawLines.length && rawLines[k].trim() === '') k++;
  if (k >= rawLines.length) return null;
  const m = rawLines[k].match(labelRe);
  if (!m) return null;
  const fenceOnSameLine = Boolean(m[1]);
  return readFencedBlock(rawLines, k + 1, fenceOnSameLine);
}

/**
 * Module-local authored-block extractor. Returns every SEARCH/REPLACE-style block in `body`
 * as { kind, search, replace, label, line }, where kind is 'at_marker' for @@SEARCH blocks and
 * the category-(b) kinds otherwise. Each authored block appears once.
 */
export function extractAuthoredBlocks(body) {
  const rawLines = String(body).split(/\r?\n/);
  // @@ grammar view: fence lines read as blank.
  const atLines = rawLines.map((l) => (AUTHORED_FENCE_LINE.test(l) ? '' : l));
  const isMarker = (l, marker) => l.trimEnd() === marker;
  // A block body is read from the raw lines, so a fence line inside a SEARCH or REPLACE body is
  // body text (backlog.fix.plan-review-extractor-blanks-fence-lines-in-block-bodies). A body
  // wrapped in its own fence pair (first non-blank line an opener, last non-blank line a bare
  // closer) keeps the blanked reading it had before.
  const bodyText = (from, to) => {
    const raw = rawLines.slice(from, to);
    let first = 0;
    while (first < raw.length && raw[first].trim() === '') first++;
    let last = raw.length - 1;
    while (last > first && raw[last].trim() === '') last--;
    const wrapped = last > first
      && AUTHORED_FENCE_LINE.test(raw[first])
      && AUTHORED_FENCE_CLOSE.test(raw[last]);
    return (wrapped ? atLines.slice(from, to) : raw).join('\n');
  };
  const blocks = [];
  // Line index of the previous @@ block's @@END marker, and that block's label. A block whose
  // nearest non-blank line above IS that @@END continues the same run of blocks under one
  // heading ("a ### a.mjs heading holding two blocks") and inherits the label. Prose, or any
  // other non-label line, between blocks breaks the run, so the label is never carried across
  // prose (the planner's sticky attribution, which this gate cannot verify).
  let prevAtEnd = -1;
  let prevAtLabel = null;
  let prevAtRefineAnchor = false;

  let i = 0;
  while (i < rawLines.length) {
    const raw = rawLines[i];

    // @@SEARCH ... @@REPLACE ... @@END
    if (isMarker(atLines[i], AUTHORED_MARKER_SEARCH)) {
      let j = i + 1;
      while (j < atLines.length && !isMarker(atLines[j], AUTHORED_MARKER_REPLACE)) j++;
      let k = j + 1;
      while (k < atLines.length && !isMarker(atLines[k], AUTHORED_MARKER_END)) k++;
      if (j < atLines.length && k < atLines.length) {
        const aboveIdx = nearestNonBlankIndexAbove(atLines, i);
        const continuesRun = aboveIdx >= 0 && aboveIdx === prevAtEnd;
        const label = continuesRun
          ? prevAtLabel
          : labelFromLine(aboveIdx >= 0 ? atLines[aboveIdx] : null);
        // backlog.fix.identity-anchor-location-unverified-by-plan-gates: a block whose label
        // heading has the refine-anchor marker line (REFINE_ANCHOR_MARKER_LINE) as its nearest
        // non-blank line above is flagged refineAnchor (refine's add_search_pattern writes that
        // marker above every identity anchor it injects) and is exempt from
        // anchored_location_unedited. The marker is ordinary text, NOT a security boundary or
        // provenance proof, and authors do not write it
        // (backlog.fix.identity-anchor-gate-verdicts-disagree): a stale anchor is cleared by
        // editing its location or deleting the identity block.
        let refineAnchor = false;
        if (continuesRun) {
          refineAnchor = prevAtRefineAnchor;
        } else if (label !== null && aboveIdx >= 0) {
          const markerIdx = nearestNonBlankIndexAbove(atLines, aboveIdx);
          refineAnchor = markerIdx >= 0 && REFINE_ANCHOR_MARKER_LINE.test(atLines[markerIdx]);
        }
        blocks.push({
          kind: 'at_marker',
          search: bodyText(i + 1, j),
          replace: bodyText(j + 1, k),
          label,
          refineAnchor,
          line: i + 1,
        });
        prevAtEnd = k;
        prevAtLabel = label;
        prevAtRefineAnchor = refineAnchor;
        i = k + 1;
        continue;
      }
      i++;
      continue;
    }

    // <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE
    if (CONFLICT_SEARCH_LINE.test(raw)) {
      let j = i + 1;
      while (j < rawLines.length && !CONFLICT_DIVIDER_LINE.test(rawLines[j])) j++;
      let k = j + 1;
      while (k < rawLines.length && !CONFLICT_REPLACE_LINE.test(rawLines[k])) k++;
      if (j < rawLines.length && k < rawLines.length) {
        blocks.push({
          kind: 'conflict_marker',
          search: rawLines.slice(i + 1, j).join('\n'),
          replace: rawLines.slice(j + 1, k).join('\n'),
          label: labelFromLine(nearestNonBlankAbove(rawLines, i)),
          line: i + 1,
        });
        i = k + 1;
        continue;
      }
    }

    // #### SEARCH + fence, #### REPLACE + fence (heading-format pair)
    if (HEADING_PAIR_SEARCH_LINE.test(raw)) {
      const s = readFencedBlock(rawLines, i + 1);
      const r = s ? readLabelledFence(rawLines, s.end + 1, HEADING_PAIR_REPLACE_LINE) : null;
      if (s && r) {
        blocks.push({
          kind: 'heading_pair',
          search: s.text,
          replace: r.text,
          label: labelFromLine(nearestNonBlankAbove(rawLines, i)),
          line: i + 1,
        });
        i = r.end + 1;
        continue;
      }
    }

    // SEARCH: + fence, REPLACE: + fence (fenced pair; counted once whether or not an
    // `### Edit: <path>` heading sits above it)
    if (FENCED_PAIR_SEARCH_LINE.test(raw)) {
      const m = raw.match(FENCED_PAIR_SEARCH_LINE);
      const s = readFencedBlock(rawLines, i + 1, Boolean(m[1]));
      const r = s ? readLabelledFence(rawLines, s.end + 1, FENCED_PAIR_REPLACE_LINE) : null;
      if (s && r) {
        blocks.push({
          kind: 'fenced_pair',
          search: s.text,
          replace: r.text,
          label: labelFromLine(nearestNonBlankAbove(rawLines, i)),
          line: i + 1,
        });
        i = r.end + 1;
        continue;
      }
    }

    // Add after/following/before/preceding `anchor`: + fence
    const add = raw.match(ADD_ANCHOR_LINE);
    if (add) {
      const code = readFencedBlock(rawLines, i + 1);
      if (code) {
        blocks.push({
          kind: 'add_anchor',
          anchor: add[2].trim(),
          search: add[2].trim(),
          replace: null,
          newCode: code.text,
          label: labelFromLine(nearestNonBlankAbove(rawLines, i)),
          line: i + 1,
        });
        i = code.end + 1;
        continue;
      }
    }

    i++;
  }
  return blocks;
}

const NON_AT_KIND_REASON = {
  conflict_marker: UNATTRIBUTED_BLOCK_REASONS.conflictMarker,
  heading_pair: UNATTRIBUTED_BLOCK_REASONS.headingFormatPair,
  fenced_pair: UNATTRIBUTED_BLOCK_REASONS.fencedPair,
  add_anchor: UNATTRIBUTED_BLOCK_REASONS.addAfterBefore,
};

/**
 * Compare the authored blocks in `authoredStoryBody` with the plan's edits.
 *
 * Returns { errors, warnings, unplannedBlocks, unattributedBlocks }:
 *   - unplannedBlocks: number of distinct (file, normalized SEARCH) pairs, bound by exact label
 *     to a declared op:edit target, for which the plan carries no edit on that same file whose
 *     normalizeWhitespace(search) equals normalizeWhitespace(authored.trimEnd()). Both plan
 *     shapes count (edits[].search and single-edit step.search); the comparison is per (file,
 *     SEARCH), never per step. One blocking error per file with a missing pair.
 *   - unattributedBlocks: number of non-identity authored blocks this check could NOT verify —
 *     @@SEARCH blocks not bound to exactly one declared op:edit target (no label, a non-exact
 *     label, a label naming no declared target) plus every block in a grammar not evaluated
 *     here (fenced SEARCH:/REPLACE: pairs, conflict-marker blocks, heading-format pairs,
 *     Add after/before blocks). Identity blocks (SEARCH === REPLACE after trimEnd) and blocks
 *     whose label exactly names a declared op:create target are excluded from both counts.
 *     One NON-blocking warning per counted block.
 *   - errors also carries anchored_location_unedited (one per file): identity @@SEARCH blocks
 *     bound by exact label to a declared op:edit target are anchored locations, each of which
 *     must be overlapped (normalized SEARCH contains the anchor, or the anchor contains it) by a
 *     real plan edit (REPLACE differs from SEARCH after trimEnd) on the same file. Anchors whose
 *     heading carries the `<!-- rks:refine-anchor -->` marker line directly above it are exempt.
 */
function checkAuthoredBlocks(authoredStoryBody, plan, targetFiles) {
  const declared = declaredTargetOps(targetFiles);

  // Planned (file, normalized SEARCH) pairs. File read as Layer 0 reads it: s.path || s.target.
  const planned = new Set();
  for (const s of Array.isArray(plan?.steps) ? plan.steps : []) {
    const file = s?.path || s?.target;
    if (!file) continue;
    const searches = Array.isArray(s.edits)
      ? s.edits.map((e) => (typeof e?.search === 'string' ? e.search : null)).filter((v) => v !== null)
      : (typeof s.search === 'string' ? [s.search] : []);
    for (const search of searches) planned.add(`${file}\u0000${normalizeWhitespace(search)}`);
  }

  // Real plan edits per file, for anchored_location_unedited: normalized SEARCH of every edit
  // whose REPLACE differs from its SEARCH after trimEnd. Steps without a SEARCH (edit_file) are
  // never collected, the same rule the shortfall check applies.
  const realEditsByFile = new Map(); // file -> normSearch[]
  for (const s of Array.isArray(plan?.steps) ? plan.steps : []) {
    const file = s?.path || s?.target;
    if (!file) continue;
    const pairs = Array.isArray(s.edits)
      ? s.edits.filter((e) => typeof e?.search === 'string').map((e) => [e.search, e.replace])
      : (typeof s.search === 'string' ? [[s.search, s.replace]] : []);
    for (const [search, replace] of pairs) {
      if (typeof replace === 'string' && replace.trimEnd() === search.trimEnd()) continue;
      const norm = normalizeWhitespace(search);
      if (norm === '') continue;
      if (!realEditsByFile.has(file)) realEditsByFile.set(file, []);
      realEditsByFile.get(file).push(norm);
    }
  }

  const authoredBlocks = extractAuthoredBlocks(authoredStoryBody);
  const authoredByFile = new Map(); // file -> Map(normSearch -> rawSearch)
  // Anchored locations for anchored_location_unedited below, collected by the helper that
  // findAnchoredLocationUneditedIssues also calls (backlog.fix.identity-anchor-gate-verdicts-disagree).
  const anchoredByFile = collectIdentityAnchors(authoredBlocks, declared);
  const warnings = [];
  for (const block of authoredBlocks) {
    const searchTrimmed = String(block.search ?? '').trimEnd();
    // Identity blocks never enter unplannedBlocks or unattributedBlocks.
    if (isIdentityAuthoredBlock(block)) continue;

    const labelOp = block.label !== null ? declared.get(block.label) : undefined;
    // For category-(b) grammars a leading `Edit:` on the label is noise; strip it only for the
    // op:create exclusion and for reporting, never for binding.
    const bLabel = block.label !== null ? block.label.replace(AUTHORED_EDIT_PREFIX, '').trim() : null;

    let reason;
    if (block.kind === 'at_marker') {
      if (labelOp === 'create') continue;
      if (labelOp === 'edit') {
        const norm = normalizeWhitespace(searchTrimmed);
        if (!authoredByFile.has(block.label)) authoredByFile.set(block.label, new Map());
        const perFile = authoredByFile.get(block.label);
        if (!perFile.has(norm)) perFile.set(norm, searchTrimmed);
        continue;
      }
      reason = block.label === null
        ? UNATTRIBUTED_BLOCK_REASONS.noLabel
        : labelOp === 'other'
          ? UNATTRIBUTED_BLOCK_REASONS.declaredTargetNotEdit
          : UNATTRIBUTED_BLOCK_REASONS.labelNotDeclaredTarget;
    } else {
      if (labelOp === 'create' || (bLabel !== null && declared.get(bLabel) === 'create')) continue;
      reason = NON_AT_KIND_REASON[block.kind];
    }

    const reportedLabel = block.kind === 'at_marker' ? block.label : bLabel;
    const preview = block.kind === 'add_anchor'
      ? previewText(`${block.anchor}\n${block.newCode ?? ''}`, 200)
      : previewText(searchTrimmed, 200);
    warnings.push({
      check: 'unattributed_authored_block',
      severity: 'warning',
      type: 'unattributed_authored_block',
      reason,
      label: reportedLabel || null,
      line: block.line,
      preview,
      message: `Authored block at story line ${block.line}${reportedLabel ? ` (label "${reportedLabel}")` : ''} was not verified against the plan: ${UNATTRIBUTED_REASON_TEXT[reason]}.`,
    });
  }

  const errors = [];
  let unplannedBlocks = 0;
  for (const [file, perFile] of authoredByFile) {
    const missing = [];
    for (const [norm, rawSearch] of perFile) {
      if (!planned.has(`${file}\u0000${norm}`)) missing.push(rawSearch);
    }
    if (missing.length === 0) continue;
    unplannedBlocks += missing.length;
    const missingPreviews = missing.map((m) => previewText(m, 200));
    errors.push({
      check: 'authored_block_shortfall',
      severity: 'error',
      type: 'authored_block_shortfall',
      file,
      authored: perFile.size,
      matched: perFile.size - missing.length,
      missingPreviews,
      message: `Plan is missing ${missing.length} of ${perFile.size} authored @@SEARCH block(s) for ${file} (matched ${perFile.size - missing.length}). Missing SEARCH: ${missingPreviews.map((p) => JSON.stringify(p)).join('; ')} — re-plan.`,
      suggestion: 'replan',
    });
  }

  // anchored_location_unedited: each anchored location must be overlapped by a real plan edit on
  // the same file — its normalized SEARCH contains the normalized anchor, or the anchor contains
  // it. One blocking error per file with unedited locations.
  for (const [file, perFile] of anchoredByFile) {
    const edits = realEditsByFile.get(file) || [];
    const missing = [];
    for (const [norm, rawAnchor] of perFile) {
      const covered = anchorOverlapsAny(edits, norm);
      if (!covered) missing.push(rawAnchor);
    }
    if (missing.length === 0) continue;
    const missingPreviews = missing.map((m) => previewText(m, 200));
    errors.push({
      check: 'anchored_location_unedited',
      severity: 'error',
      type: 'anchored_location_unedited',
      file,
      anchored: perFile.size,
      edited: perFile.size - missing.length,
      missingPreviews,
      message: `Plan never edits ${missing.length} of ${perFile.size} identity-anchored location(s) (SEARCH === REPLACE) in ${file}: ${missingPreviews.map((p) => JSON.stringify(p)).join('; ')}. Either edit each anchored location in the plan (a search_replace on ${file} whose SEARCH overlaps the anchor and whose REPLACE differs), or delete the identity block from the story body. An identity block approves no change.`,
      suggestion: 'replan',
    });
  }

  return { errors, warnings, unplannedBlocks, unattributedBlocks: warnings.length };
}

// backlog.fix.identity-anchor-gate-verdicts-disagree: the parts of the anchored-location rule,
// shared by checkAuthoredBlocks (rks_plan_review) and findAnchoredLocationUneditedIssues
// (rks_plan_ready, rks_arch_verdict, rks_test_block_check). Neither caller keeps an inline copy, so
// the gates cannot disagree about which identity blocks are anchored locations or what overlaps one.

/** Declared targetFiles as path -> 'edit' | 'create' | 'other'. 'create' wins; 'edit' beats 'other'. */
function declaredTargetOps(targetFiles) {
  const declared = new Map();
  for (const tf of Array.isArray(targetFiles) ? targetFiles : []) {
    const tfPath = typeof tf === 'string' ? tf : tf?.path;
    if (!tfPath) continue;
    const isCreate = typeof tf === 'object' && tf !== null && (tf.op === 'create' || tf.action === 'CREATE' || tf.create === true);
    const isEdit = typeof tf === 'object' && tf !== null && (tf.op === 'edit' || tf.action === 'EDIT');
    const op = isCreate ? 'create' : isEdit ? 'edit' : 'other';
    const prev = declared.get(tfPath);
    if (prev === 'create' || (prev === 'edit' && op === 'other')) continue;
    declared.set(tfPath, op);
  }
  return declared;
}

/** True when an authored block has a REPLACE side equal to its SEARCH side after trimEnd. */
function isIdentityAuthoredBlock(block) {
  return block.replace !== null && block.replace !== undefined
    && String(block.search ?? '').trimEnd() === String(block.replace).trimEnd();
}

/**
 * The anchored locations among authored blocks: identity at-marker blocks bound by exact label to a
 * declared op:edit target, refine-marked ones excluded. Unlabelled identity blocks and those bound
 * to a non-edit or undeclared label are not collected. Returns file -> Map(normAnchor -> rawAnchor).
 */
function collectIdentityAnchors(blocks, declared) {
  const anchoredByFile = new Map();
  for (const block of blocks) {
    if (!isIdentityAuthoredBlock(block) || block.kind !== 'at_marker' || block.refineAnchor) continue;
    if (block.label === null || declared.get(block.label) !== 'edit') continue;
    const searchTrimmed = String(block.search ?? '').trimEnd();
    const norm = normalizeWhitespace(searchTrimmed);
    if (norm === '') continue;
    if (!anchoredByFile.has(block.label)) anchoredByFile.set(block.label, new Map());
    const perFile = anchoredByFile.get(block.label);
    if (!perFile.has(norm)) perFile.set(norm, searchTrimmed);
  }
  return anchoredByFile;
}

/** An anchor is overlapped when a normalized SEARCH contains it or it contains that SEARCH. */
function anchorOverlapsAny(normSearches, normAnchor) {
  return normSearches.some((s) => s.includes(normAnchor) || normAnchor.includes(s));
}

/**
 * backlog.fix.identity-anchor-gate-verdicts-disagree: rks_plan_review's anchored_location_unedited
 * rule applied to the story alone, for the gates before planning. Each anchored location
 * (collectIdentityAnchors) must be overlapped (anchorOverlapsAny) by an authored at-marker block bound
 * by exact label to the same declared op:edit target whose REPLACE differs from its SEARCH. Such a
 * block is forced into the plan by authored_block_shortfall, so a story this returns [] for cannot
 * fail plan_review's anchored_location_unedited with a plan that carries its blocks. One issue per
 * file. Pure: reads no file. Deliberately not wrapped in a try/catch; a failure surfaces to the caller.
 *
 * @param {{ frontmatter: object, body: string }} input
 * @returns {Array<{ check: 'anchored_location_unedited', file: string, message: string, suggestion: string }>}
 */
export function findAnchoredLocationUneditedIssues({ frontmatter, body }) {
  const storyId = typeof frontmatter?.id === 'string' && frontmatter.id.length > 0 ? frontmatter.id : '(story id not recorded)';
  const declared = declaredTargetOps(frontmatter?.targetFiles);
  const blocks = extractAuthoredBlocks(typeof body === 'string' ? body : '');
  const anchoredByFile = collectIdentityAnchors(blocks, declared);
  const realByFile = new Map(); // file -> normSearch[] of authored blocks whose REPLACE differs
  for (const block of blocks) {
    if (block.kind !== 'at_marker' || block.label === null || declared.get(block.label) !== 'edit') continue;
    if (block.replace === null || block.replace === undefined || isIdentityAuthoredBlock(block)) continue;
    const norm = normalizeWhitespace(String(block.search ?? '').trimEnd());
    if (norm === '') continue;
    if (!realByFile.has(block.label)) realByFile.set(block.label, []);
    realByFile.get(block.label).push(norm);
  }
  const issues = [];
  for (const [file, perFile] of anchoredByFile) {
    const edits = realByFile.get(file) || [];
    const missing = [];
    for (const [norm, rawAnchor] of perFile) {
      if (!anchorOverlapsAny(edits, norm)) missing.push(rawAnchor);
    }
    if (missing.length === 0) continue;
    const previews = missing.map((m) => JSON.stringify(previewText(m, 200))).join('; ');
    issues.push({
      check: 'anchored_location_unedited',
      file,
      message: `Story ${storyId} has ${missing.length} identity block(s) (SEARCH equal to REPLACE) labelled with op:edit target "${file}" that no authored block for that file whose REPLACE differs overlaps: ${previews}. rks_plan_review refuses a plan that does not edit those locations (anchored_location_unedited).`,
      suggestion: `Replace each such block for ${file} with the change itself, a block whose REPLACE differs from its SEARCH (to insert lines, put the location line in SEARCH and the location line followed by the inserted lines in REPLACE), or delete it. An identity block approves no change.`,
    });
  }
  return issues;
}

/**
 * Build the reviewPlan arguments for the rks_plan_review handler.
 *
 * Pure and exported so the handler wiring is testable behaviourally (no server.mjs source-text
 * assertion, no MCP subprocess harness). `authoredStoryBody` is the note body when the note
 * carries string `content`, else null. `problemContent` is never set, so the Phase 1
 * completeness gate is not reachable from rks_plan_review through this helper.
 *
 * `authoredBlockCheckSkipped` distinguishes "a problemId was given but the authored-block check
 * could not run" from the label-only call (no problemId), where it stays null:
 *   - 'note_unreadable'          — the read threw or returned nothing
 *   - 'note_content_not_string'  — the note was read but has no string `content`
 */
export function buildPlanReviewArgs({ projectRoot, plan, note = null, targetFiles, problemId = null, noteReadError = null } = {}) {
  const authoredStoryBody = note && typeof note.content === 'string' ? note.content : null;
  let authoredBlockCheckSkipped = null;
  if (problemId && authoredStoryBody === null) {
    const reason = (noteReadError || note === null || note === undefined) ? 'note_unreadable' : 'note_content_not_string';
    authoredBlockCheckSkipped = { problemId, reason };
  }
  return { projectRoot, plan, targetFiles, checkExecutableSteps: true, authoredStoryBody, authoredBlockCheckSkipped, problemId };
}

/**
 * The `[rks.plan_review]` log line for the authored-block check, or null when there is nothing
 * to say (no skip recorded and neither count above 0 — including every label-only call).
 * Pure: this module stays log-free; the rks_plan_review handler emits the line.
 */
export function formatPlanReviewBlockLog({ problemId = null, unplannedBlocks = null, unattributedBlocks = null, authoredBlockCheckSkipped = null } = {}) {
  const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ');
  if (authoredBlockCheckSkipped) {
    const id = problemId || authoredBlockCheckSkipped.problemId;
    return oneLine(`[rks.plan_review] authored-block check skipped for ${id}: reason=${authoredBlockCheckSkipped.reason}`);
  }
  const above = (n) => typeof n === 'number' && n > 0;
  if (!above(unplannedBlocks) && !above(unattributedBlocks)) return null;
  return oneLine(`[rks.plan_review] ${problemId || '(no problemId)'}: unplannedBlocks=${unplannedBlocks} unattributedBlocks=${unattributedBlocks}`);
}

export async function reviewPlan({ projectRoot, plan, problemContent, llmCall, storyMeta, targetFiles, checkExecutableSteps = false, authoredStoryBody = null, authoredBlockCheckSkipped = null, problemId = null }) {
  const issues = [];
  const warnings = [];

  // backlog.fix.plan-review-per-file-block-count-shortfall: authored-block shortfall check.
  // Runs ONLY when authoredStoryBody is a string (only the rks_plan_review handler supplies it,
  // via buildPlanReviewArgs). problemContent never triggers it, so the persistAndFinalize and
  // exec.mjs recheck callers are unchanged. unplannedBlocks / unattributedBlocks are null when
  // the check did not run and a number when it ran (see checkAuthoredBlocks for their meaning).
  let unplannedBlocks = null;
  let unattributedBlocks = null;
  if (typeof authoredStoryBody === 'string') {
    const authored = checkAuthoredBlocks(authoredStoryBody, plan, targetFiles);
    issues.push(...authored.errors);
    warnings.push(...authored.warnings);
    unplannedBlocks = authored.unplannedBlocks;
    unattributedBlocks = authored.unattributedBlocks;
  }

  // Layer 0 (backlog.fix.plan-review-validates-target-coverage): every declared targetFile must
  // have a covering step — op:create by a create_file step, op:edit by search_replace/edit_file.
  // This catches the planner silently dropping create_file steps (which otherwise passes review,
  // since every other check only inspects steps that ARE present). No-op when no targetFiles are
  // declared, so existing callers that don't pass targetFiles are unaffected.
  const declaredTargets = Array.isArray(targetFiles) ? targetFiles : [];
  if (declaredTargets.length > 0) {
    const steps = plan.steps || [];
    const createPaths = new Set(steps.filter(s => s.action === 'create_file').map(s => s.path || s.target).filter(Boolean));
    const editPaths = new Set(steps.filter(s => s.action === 'search_replace' || s.action === 'edit_file').map(s => s.path || s.target).filter(Boolean));
    const anyExecPaths = new Set(steps.filter(s => s.action && s.action !== 'note').map(s => s.path || s.target).filter(Boolean));
    const uncovered = [];
    for (const tf of declaredTargets) {
      const tfPath = typeof tf === 'string' ? tf : tf?.path;
      if (!tfPath) continue;
      const isCreate = typeof tf === 'object' && tf !== null && (tf.op === 'create' || tf.action === 'CREATE' || tf.create === true);
      const isEdit = typeof tf === 'object' && tf !== null && (tf.op === 'edit' || tf.action === 'EDIT');
      const covered = isCreate ? createPaths.has(tfPath)
        : isEdit ? editPaths.has(tfPath)
          : anyExecPaths.has(tfPath);
      if (!covered) uncovered.push({ path: tfPath, op: isCreate ? 'create' : 'edit' });
    }
    if (uncovered.length > 0) {
      issues.push({
        check: 'incomplete_target_coverage',
        severity: 'error',
        type: 'incomplete_target_coverage',
        message: `Plan is missing a covering step for ${uncovered.length} declared targetFile(s): ${uncovered.map(u => `${u.path} (op:${u.op})`).join(', ')}. The planner dropped these targets — re-plan.`,
        uncovered,
        suggestion: 'replan',
      });
    }
  }

  // Layer 0b (backlog.fix.plan-duplicate-create-file-steps): UNCONDITIONAL — outside the
  // declaredTargets block, so it also fires from the exec.mjs recheck, which passes no targetFiles.
  // Two create_file steps for one path means exec silently applies the later copy.
  {
    const createIdsByPath = new Map();
    for (const s of plan.steps || []) {
      if (!s || s.action !== 'create_file') continue;
      const raw = s.path || s.target;
      if (!raw) continue;
      const key = path.posix.normalize(String(raw).replace(/\\/g, '/'));
      if (!createIdsByPath.has(key)) createIdsByPath.set(key, []);
      createIdsByPath.get(key).push(s.id ?? null);
    }
    const duplicates = [...createIdsByPath].filter(([, ids]) => ids.length > 1).map(([p, ids]) => ({ path: p, stepIds: ids }));
    if (duplicates.length > 0) {
      issues.push({
        check: 'duplicate_create_file_path',
        severity: 'error',
        type: 'duplicate_create_file_path',
        message: `Plan has more than one create_file step for the same path: ${duplicates.map(d => `${d.path} (steps ${d.stepIds.join(', ')})`).join('; ')}. exec would apply the later copy over the earlier one — re-plan.`,
        duplicates,
        suggestion: 'replan',
      });
    }
  }

  // Layer 1 (optional): Reject plans with no executable steps (note-only or empty).
  // Only applied when checkExecutableSteps=true (i.e. from rks_plan_review MCP handler).
  // NOT applied for the planner's internal quality check — the planner already handles
  // note-only plans via its retry loop and returns them as-is after exhausting retries.
  if (checkExecutableSteps) {
    const hasExecutable = (plan.steps || []).some(s => s?.action !== 'note');
    if (!hasExecutable) {
      issues.push({
        check: 'no_executable_steps',
        severity: 'error',
        type: 'no_executable_steps',
        message: 'Plan contains only note step(s) and no executable actions. Run rks_refine to resolve the outstanding notes, then retry rks_plan.',
        suggestion: 'refine',
      });
    }
  }

  // Layer 2: Check test coverage (skip when paired story has a linked testStory)
  const testCoverageIssues = checkTestCoverage(plan, { testStory: storyMeta?.testStory });
  warnings.push(...testCoverageIssues);

  // Paths this plan's create_file steps will produce — exempt from the on-disk
  // SEARCH-anchor check below (the file is created at apply time). (N2 Option 1)
  const createdPaths = new Set(
    (plan.steps || [])
      .filter((s) => s && s.action === 'create_file')
      .map((s) => s.path || s.target)
      .filter(Boolean),
  );

  // Per-target rewrite authorizations for this story (empty set → gate behaves as before).
  const authorizedRewriteFiles = computeAuthorizedRewriteFiles(storyMeta, targetFiles);
  // backlog.fix.approved-story-refine-to-planner-note: on an approved story the destructive-rewrite
  // acknowledgment lives in the planner note. A current one adds its paths; a stale one adds nothing.
  for (const p of plannerNoteRewriteFiles(projectRoot, problemId || plan?.problemId || null)) authorizedRewriteFiles.add(p);

  for (const step of plan.steps || []) {
    issues.push(...checkDestructiveEdit(projectRoot, step, authorizedRewriteFiles));
    issues.push(...checkTruncatedContent(step));
    if (step.action === 'create_file') {
      issues.push(...checkCreateFileStep(projectRoot, step));
    }
    issues.push(...checkSearchReplacePatterns(projectRoot, step, createdPaths));
    warnings.push(...checkSemanticPreservation(projectRoot, step));
  }

  // Cross-step: detect overlapping/dependent edit regions on the same file
  issues.push(...checkOverlappingEditRegions(plan, projectRoot));

  // Cross-step: flag generated imports of packages not declared in package.json (and not
  // covered by a dependency-add step) — they fail module resolution at exec.
  issues.push(...checkImportGrounding(projectRoot, plan));
  issues.push(...checkRedundantDependencyAdds(projectRoot, plan));

  // Phase 1: Completeness heuristics
  if (problemContent) {
    const heuristic = checkPlanCompleteness(problemContent, plan);

    if (heuristic.triggerSemanticCheck && llmCall) {
      try {
        // Phase 2: LLM semantic check
        const semantic = await semanticCoverageCheck(problemContent, plan, llmCall);

        if (semantic.severity === 'error') {
          issues.push({
            check: 'incomplete_plan',
            severity: 'error',
            message: semantic.message,
            missingCriteria: semantic.missingCriteria,
            suggestion: semantic.suggestion
          });
        } else if (semantic.severity === 'warning') {
          warnings.push({
            check: 'sparse_plan',
            severity: 'warning',
            message: semantic.message
          });
        }
        // severity 'ok' -> heuristic was false positive, skip
      } catch (e) {
        // LLM failed - fall back to heuristic warning only
        if (heuristic.severity === 'warning') {
          warnings.push({
            check: 'incomplete_plan_heuristic',
            severity: 'warning',
            message: heuristic.message
          });
        }
      }
    } else if (heuristic.severity === 'warning') {
      // No LLM available, use heuristic warning only
      warnings.push({
        check: 'incomplete_plan_heuristic',
        severity: 'warning',
        message: heuristic.message
      });
    }
  }

  // Separate errors from warnings
  const errors = issues.filter(i => i.severity === 'error');
  const allWarnings = [...issues.filter(i => i.severity === 'warning'), ...warnings];

  return {
    ok: errors.length === 0,
    errors,
    warnings: allWarnings,
    // backlog.fix.dependency-add-contract-executable: DERIVE the advice from what actually went wrong.
    //
    // This used to return a hardcoded [decompose, use_search_replace] for ANY error — and the checks
    // had already computed the right answer. `checkImportGrounding` attaches `suggestion:
    // 'ground_imports'` to each issue it raises, and this line threw it away.
    //
    // The advice is not decoration. It travels: planner-persistence copies these into the plan-failure
    // marker, and server.mjs splices them into the response the Build Governor reads. So a plan
    // rejected for importing an undeclared package told the Governor to "decompose" and "use
    // search_replace" — neither of which can possibly declare a dependency. The Governor followed
    // advice that could not work, and a greenfield build burned two identical retries on it.
    suggestions: deriveSuggestions(errors),
    hash: computePlanHash(plan),
    // Distinct (file, SEARCH) authored blocks bound to a declared op:edit target that no plan
    // edit carries; null when the authored-block check did not run.
    unplannedBlocks,
    // Authored blocks the check could not verify (unbound @@SEARCH blocks and unevaluated
    // grammars), each also a non-blocking warning; null when the check did not run.
    unattributedBlocks,
    // null, or { problemId, reason } when a problemId was given but the note was unreadable
    // ('note_unreadable') or had no string content ('note_content_not_string'), so the check
    // could not run. Passed through unchanged; never an error or warning, never changes ok.
    authoredBlockCheckSkipped: authoredBlockCheckSkipped ?? null,
  };
}

/** The remedies the failing checks themselves named, de-duplicated. Never a hardcoded guess. */
const SUGGESTION_DETAIL = {
  ground_imports:
    'Import only packages declared in package.json, or emit an explicit dependency-add step ' +
    '(an `npm install <pkg>` run_command, or a package.json edit) in the SAME plan.',
  remove_redundant_dependency_add:
    'The package is already declared in package.json — drop the dependency-add step. Installing an ' +
    'already-declared package rewrites the manifest for no reason and trips the scope guard.',
  use_search_replace: 'Specify search_replace patterns in requirements',
};

export function deriveSuggestions(errors) {
  if (!errors?.length) return [];
  const types = [];
  for (const e of errors) {
    if (e?.suggestion && !types.includes(e.suggestion)) types.push(e.suggestion);
  }
  // Only when no check named a remedy do we fall back to the generic pair — and even then it is a
  // guess, so it is the LAST resort rather than the only answer.
  if (types.length === 0) types.push('use_search_replace');
  return types.map((type) => ({ type, detail: SUGGESTION_DETAIL[type] || type }));
}

export default { reviewPlan, computePlanHash };

/**
 * backlog.fix.planned-state-plan-contents-disclosure
 *
 * A plan could not be verified before it executed. `rks_exhaustive_search` answers "does the
 * tree contain this literal", but nothing reachable from chain state `planned` answered "what
 * does the plan SAY": rks_plan_review returned only { ok, errors, warnings, suggestions, hash }
 * — anchor text appeared solely as an 80-char patternPreview on a FAILING pattern, so a passing
 * review told you nothing about what would be written. rks_exec's dryRun was doubly unusable,
 * and dendron_read_note is not admitted in `planned`.
 *
 * These two shapers exist as exported functions rather than inline handler code on purpose:
 * server.mjs's only live harness is the subprocess MCP contract client and this project forbids
 * source-text assertions, so logic inlined at the handler would be untestable by any sanctioned
 * means.
 *
 * Field-layout note (decided at ARCH, from evidence already in the tree): `_governorState`
 * occurs at 8 sites in server.mjs and always means "about the governor session, not about the
 * artifact". So session metadata keeps the underscore prefix and plan identity/contents — which
 * describe the artifact — are plain. Identity is ONE object rather than three loose top-level
 * keys, which is exactly how two stories previously arrived at two names for one thing.
 */

/** Max steps disclosed before truncating. Bounds the response; the count is always exact. */
export const PLAN_DISCLOSURE_MAX_STEPS = 200;

/**
 * Identity of the plan a review describes.
 *
 * Emitted on EVERY branch that resolved a run dir, not gated on `ok` — a caller debugging a
 * FAILING review needs to know which plan failed at least as much as a passing one does.
 *
 * @param {object} args
 * @param {string|null} [args.planPath]
 * @param {string|null} [args.runDir]
 * @param {string|null} [args.slug]
 * @param {string|null} [args.problemId]
 * @param {string|null} [args.identifiedBy] - how the run dir was chosen ('label' | 'problemId' | 'latest')
 * @returns {{ planPath: string|null, runDir: string|null, slug: string|null, problemId: string|null, identifiedBy: string|null }}
 */
export function resolvedPlanIdentity({ planPath = null, runDir = null, slug = null, problemId = null, identifiedBy = null } = {}) {
  return { planPath, runDir, slug, problemId, identifiedBy };
}

/**
 * What the plan will actually do, per step.
 *
 * `search` is the load-bearing field: search_replace steps carry their payload on `s.edits`,
 * not on `s.content`, which is why every previous preview came back null for exactly the step
 * type a caller needs to verify. Both shapes are read here.
 *
 * @param {object} plan
 * @param {{ maxSteps?: number }} [opts]
 * @returns {{ stepCount: number, truncated: boolean, steps: Array<object> }}
 */
export function describePlanContents(plan, { maxSteps = PLAN_DISCLOSURE_MAX_STEPS } = {}) {
  const all = Array.isArray(plan?.steps) ? plan.steps : [];
  const shown = all.slice(0, maxSteps);
  const steps = shown.map((s, index) => {
    const target = s?.path || s?.target || null;
    // search_replace: payload lives on `edits`. Other actions may carry `content`.
    const edits = Array.isArray(s?.edits) ? s.edits : null;
    const search = edits
      ? edits.map((e) => (typeof e?.search === 'string' ? e.search : null)).filter((v) => v !== null)
      : (typeof s?.search === 'string' ? [s.search] : []);
    return {
      index,
      action: s?.action || null,
      target,
      search,
      editCount: edits ? edits.length : search.length,
    };
  });
  const truncated = all.length > shown.length;
  return {
    stepCount: all.length,
    truncated,
    // Enumerability requires the caller be told WHAT was withheld and why, not merely that
    // something was. A bare boolean leaves "did I see everything?" unanswerable without
    // knowing the cap, so the cap and the withheld count travel with the flag.
    maxSteps,
    // Display truncation ONLY: plan steps cut from this disclosure list (all.length minus the
    // shown slice). It does NOT count story blocks missing from the plan — that is reviewPlan's
    // `unplannedBlocks` (backlog.fix.plan-review-per-file-block-count-shortfall, option b).
    omittedSteps: all.length - shown.length,
    truncationReason: truncated
      ? `Only the first ${maxSteps} of ${all.length} steps are listed; stepCount is exact.`
      : null,
    steps,
  };
}

/** Truncate for preview without assuming the input is already a string. */
function previewText(value, limit = 300) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value);
  return s.length > limit ? s.slice(0, limit) + '...' : s;
}

/**
 * Shape one plan step for an exec dry-run preview.
 *
 * Extracted as a pure exported function so its test can assert BEHAVIOUR. The first version of
 * this coverage scanned exec.mjs source for the tokens `s.edits` and `s.content`, which pins
 * spelling rather than conduct and is the same brittleness this repo's ARCH prompt tells
 * stories to avoid — flagged in review, and correctly.
 *
 * Length is measured on the COERCED string: reading `.length` off the original value while
 * slicing the coercion appends the ellipsis against the wrong measurement for any non-string
 * content (a Buffer, a number).
 *
 * @param {object} step
 * @param {number} idx - zero-based index; the returned `step` field is 1-based
 * @returns {{ step: number, action: any, file: string|null, preview: string|null, edits: Array<{search: string|null, replace: string|null}>|null }}
 */
export function describeDryRunStep(step, idx) {
  const s = step || {};
  return {
    step: idx + 1,
    action: s.action,
    file: s.path || s.target || null,
    preview: previewText(s.content),
    // search_replace steps carry their payload here, NOT on `content` — which is why a
    // content-only preview returned null for exactly the step type a dry run exists to show.
    edits: Array.isArray(s.edits)
      ? s.edits.map((e) => ({ search: previewText(e?.search), replace: previewText(e?.replace) }))
      : null,
  };
}

/**
 * Whether a tool call should be treated as state-preserving.
 *
 * Exported as a pure predicate because the entry transition fires BEFORE the tool body
 * (advanceState is keyed on tool name and cannot see arguments), so a dry run moved the chain
 * to `executing` — strictly worse than `planned` — while doing no work at all.
 *
 * @param {string} toolName
 * @param {object} [args]
 * @returns {boolean}
 */
export function isStatePreservingCall(toolName, args = {}) {
  return toolName === 'rks_exec' && Boolean(args?.dryRun);
}
