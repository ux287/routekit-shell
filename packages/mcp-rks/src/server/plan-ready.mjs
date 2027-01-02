/**
 * Plan Ready Validation
 * Validates story readiness before planning to improve first-time yield.
 */
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { parseFrontmatter, resolveNotesDir, updateField } from "../dendron.mjs";
import { PLANNABLE_PHASES, PHASE_GATE_EXEC } from "../workflow/phases.mjs";
import { storyChangedSinceArch, ARCH_SUBJECT_VERSION } from "../workflow/arch-verdict.mjs";
import { checkGuardClearance, guardCheckIssue } from "../shared/guard-review-store.mjs";
import { findIncompleteRuns } from "../workflow/exec-state.mjs";
import { createTargetPathsMatch, findMatchingCreateTargetPath } from "../shared/create-target-path-match.mjs";
import { normalizeTargetFiles, resolveTargets } from "../shared/normalize-target-files.mjs";
import { parseTargetsFromMarkdown, parseImplementationCodeBlocks } from "../llm/targets.mjs";
import {
  patternExistsInFile,
  isIdentityHunk,
  patternPresenceInContent,
  findPatternOccurrences,
} from "../validation/search-replace.mjs";
import { AMBIGUITY_POLICY, extractExplicitEdits } from "../llm/reviewer.mjs";
import { contentEgressDecision, planPathEgressDecision } from "../shared/content-egress-policy.mjs";
// backlog.fix.gate-excerpts-withhold-protected-paths: re-exported for llm/planner.mjs, which already imports this
// module. A new import specifier in planner.mjs would break the pin owned by backlog.fix.redact-credential-shape-rules.
export { planPathEgressDecision };

// Re-exported deliberately, not incidentally. The two validators disagreeing about whether a
// non-unique pattern is fatal is the defect recorded in
// notes/research.2026.08.29.dual-search-validator-asymmetry.md; re-exporting the single shared
// constant makes "they agree" an assertable fact rather than a claim about an import statement.
export { AMBIGUITY_POLICY };
import { extractCreateFileDirectives, extractCreateFileBlocks, parseCreateHeadingPath } from "./planner-utils.mjs";
import { resolveAuthoringGuards, runAuthoringGuards } from "./authoring-guards.mjs";
import { isSynthesizedBody, extractAuthoredBlocks, checkOverlappingEditRegions, findAnchoredLocationUneditedIssues } from "./plan-quality.mjs";
import { analyzeTestContent, isBlocking, LAYER_D_TEST_FILE_PATTERN } from "./test-static-analysis.mjs";
import { isGovernancePath } from "../exec/command-runner.mjs";
import { evaluateOffRailPathAdmission, findAnchorOnlyEditTargets, findUnobservableTestFiles } from "./guardrails-audit.mjs";
import { loadProjectProtectedConfig } from "./project.mjs";
import { readPlannerNote, parsePlannerNoteItems, PLANNER_NOTE_PRETTIER_IGNORE_LINE } from "../shared/planner-note.mjs";
import { splitNoteFrontmatter } from "../shared/frontmatter.mjs";
import { checkServerImportParity } from "./server-import-parity.mjs";
import { isUserOnlySystemFile } from "../../../hooks/lib/user-only-system-files.mjs";
// backlog.fix.review-security-pattern-refused-before-build: the review's own scan and policy, so the gate and the
// review preview cannot disagree on what a block-tier security match is. planner-utils.mjs (above) already loads
// @routekit/rag into this module's graph, so this import adds no RAG load.
import { loadReviewPolicy, runPatternChecks } from "./review.mjs";

const PLANNER_NOTE_GIT_TIMEOUT_MS = 15_000;

/** One read-only git call in projectRoot. Returns stdout, or null when git fails or there is no repo. */
function plannerNoteGit(projectRoot, args) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  const r = spawnSync("git", args, {
    cwd: projectRoot,
    env,
    encoding: "utf8",
    timeout: PLANNER_NOTE_GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

const PLANNER_NOTE_HISTORY_MAX = 200;

/**
 * backlog.fix.planner-note-outdated-anchor-replaceable: did the target file change after refine
 * recorded this anchor (rather than a hook changing the planner note)? Decided from git, never
 * guessed. All must hold:
 *  - the planner note on disk is byte for byte the planner note at HEAD (nothing rewrote it since);
 *  - walking the planner note's commits back from the newest, the anchor item for this file is in
 *    every one down to the commit that introduced it (the oldest of that unbroken run);
 *  - at that introducing commit the target file held the anchor text.
 * Then the anchor was right when it was recorded, and only the file has changed since. A later
 * commit of the note for another reason (another file's anchor, a context item) does not move the
 * check off the commit that recorded the anchor. A hook that rewrote the anchor as it was committed
 * introduced text that was never in the file, so it stays a hook rewrite. Anything unreadable (no
 * git, no commit, an uncommitted note) answers false, so the hook issue is kept.
 */
function plannerAnchorOutdatedByFileChange(projectRoot, plannerNote, file, anchor, cache) {
  if (anchor === "") return false;
  const rel = plannerNote.relPath.split(path.sep).join("/");
  if (!cache.has("commits")) {
    const head = plannerNoteGit(projectRoot, ["show", `HEAD:./${rel}`]);
    let commits = [];
    if (head !== null && head === plannerNote.text) {
      const out = plannerNoteGit(projectRoot, ["log", `-n${PLANNER_NOTE_HISTORY_MAX}`, "--format=%H", "--", rel]);
      commits = out ? out.split("\n").map((l) => l.trim()).filter(Boolean) : [];
    }
    cache.set("commits", commits);
  }
  const commits = cache.get("commits");
  if (commits.length === 0) return false;
  const holdsItem = (commit) => {
    const key = `items:${commit}`;
    if (!cache.has(key)) {
      const text = plannerNoteGit(projectRoot, ["show", `${commit}:./${rel}`]);
      let keys = null;
      if (text !== null) {
        try {
          keys = new Set(parsePlannerNoteItems(splitNoteFrontmatter(text).body).items
            .filter((i) => i.kind === "anchor").map((i) => `${i.path}\u0000${i.content}`));
        } catch { keys = null; }
      }
      cache.set(key, keys);
    }
    const keys = cache.get(key);
    return keys !== null && keys.has(`${file}\u0000${anchor}`);
  };
  let introducedAt = null;
  for (const commit of commits) {
    if (!holdsItem(commit)) break;
    introducedAt = commit;
  }
  if (!introducedAt) return false;
  const key = `file:${introducedAt}:${file}`;
  if (!cache.has(key)) cache.set(key, plannerNoteGit(projectRoot, ["show", `${introducedAt}:./${file}`]));
  const thenText = cache.get(key);
  return typeof thenText === "string" && thenText.includes(anchor);
}

/**
 * Is there a plan run for this story that has NOT been consumed by an exec?
 *
 * "Consumed" is the presence of exec-state.json in the run directory — NOT the mere
 * existence of the directory. That distinction is the whole point: findIncompleteRuns
 * treats terminal `failed`/`aborted` as not-live, so a rolled-back or interrupted exec
 * yields liveRun === false while still leaving exec-state.json on disk. Keying on the
 * directory would misread those as fresh, suppress the self-heal, and reopen the
 * stranding this heal exists to fix.
 *
 * Fails CLOSED (returns false → the self-heal still fires) so a read error can never
 * strand a story at 'executing'.
 */
function hasFreshUnconsumedPlanRun(projectRoot, problemId) {
  try {
    const runsDir = path.join(projectRoot, ".rks", "runs");
    if (!fs.existsSync(runsDir)) return false;
    const slug = String(problemId).replace(/\./g, "-");
    return fs.readdirSync(runsDir).some((name) => {
      if (!name.endsWith(`_${slug}`)) return false;
      const dir = path.join(runsDir, name);
      if (!fs.existsSync(path.join(dir, "plan.json"))) return false;
      return !fs.existsSync(path.join(dir, "exec-state.json"));
    });
  } catch {
    return false;
  }
}

/**
 * Extract SEARCH blocks from markdown story body.
 * Recognizes @@SEARCH/@@REPLACE/@@END (canonical), code-fence SEARCH: blocks (legacy),
 * and heading-based #### SEARCH blocks (legacy).
 */
/**
 * Extract canonical @@SEARCH/@@REPLACE/@@END blocks as PAIRS.
 *
 * extractSearchPatterns below terminates its match at the @@REPLACE marker, so
 * the REPLACE body is structurally unreachable there. This returns both sides
 * so an anchor-only target can be distinguished from a specified change.
 * Legacy fence and heading forms carry no REPLACE side and are not returned.
 */
function extractSearchReplacePairs(markdown) {
  const pairs = [];
  const re = /^@@SEARCH\r?\n([\s\S]*?)^@@REPLACE\r?\n([\s\S]*?)^@@END\s*$/gm;
  let m;
  while ((m = re.exec(markdown)) !== null) {
    pairs.push({ search: m[1].trim(), replace: m[2].trim() });
  }
  return pairs;
}

export function extractSearchPatterns(markdown) {
  const patterns = [];

  // Canonical: @@SEARCH\n...\n@@REPLACE\n...\n@@END
  const atAtRegex = /^@@SEARCH\r?\n([\s\S]*?)^@@REPLACE\r?\n/gm;
  let match;
  while ((match = atAtRegex.exec(markdown)) !== null) {
    // Leading indentation is part of the anchor; only the trailing newline before the
    // @@REPLACE marker is boundary noise.
    const text = match[1].trimEnd();
    if (text) patterns.push(text);
  }

  // Legacy: SEARCH:\n```...\n```
  const fenceRegex = /SEARCH[:\s]*\n```(?:javascript|typescript|js|ts)?\n([\s\S]*?)```/gi;
  while ((match = fenceRegex.exec(markdown)) !== null) {
    const text = match[1].trimEnd();
    if (text) patterns.push(text);
  }

  // Legacy: #### SEARCH\n```...\n```
  const headingRegex = /^#{3,4}\s+SEARCH\s*\n```[\w]*\n([\s\S]*?)```/gim;
  while ((match = headingRegex.exec(markdown)) !== null) {
    const text = match[1].trimEnd();
    if (text) patterns.push(text);
  }

  return patterns;
}

/**
 * CRLF-insensitive key for matching an extracted SEARCH pattern to an attributed block.
 * (The private countMatches counter that stood here was replaced by the shared
 * findPatternOccurrences in validation/search-replace.mjs.)
 */
function eolKey(text) {
  return String(text).replace(/\r\n/g, "\n");
}

/**
 * The planner's create-file block map for a story body: every fenced block the planner can
 * bind a create_file step from, keyed on the path EXACTLY as written in the body. Built
 * through the planner's OWN extractors, never a proximity regex — a separate matcher can
 * disagree with what the planner actually binds, which is worse than no check at all.
 */
export function buildCreateFileBlocks(body, declaredCreatePaths) {
  return new Map([
    ...parseImplementationCodeBlocks(body || ""),
    ...extractCreateFileBlocks(body || "", { declaredCreatePaths }),
  ]);
}

// backlog.fix.create-directive-binds-only-same-section — name the ACTUAL misplacement.
// Only `suggestion` reaches ARCH (server.mjs maps gate issues to {check, file, suggestion}), so
// the diagnosis lives there; `message` carries the same information. Shapes, first match wins:
//   (a) a block binds but is placeholder-only        (b) a directive sits in a fence-less section
//   (c) another directive sits between T's and the fence   (d) a `### T` section has no fence
//   (f) a `### ` heading names T with a tail the heading grammar rejects (quoted verbatim)
//   (e) none of the above (e.g. frontmatter op:create only)
// The advice never claims a directive that does not exist.
const DIRECTIVE_LINE_RE = /\/\/\s*CREATE\s+FILE:\s*(\S+)|^[^\S\n]*#{2,3}\s*CREATE\s+FILE:\s*(\S+)/gim;

function nearestHeadingBefore(body, index) {
  const before = body.slice(0, index);
  const lines = before.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^#{1,6}\s+(.+?)\s*$/);
    if (m) return m[1];
  }
  return null;
}

// First `### ` heading line whose leading path token (bare or backticked) names `target` and
// whose remainder parseCreateHeadingPath rejects; the heading line verbatim, or null.
function findUnsupportedCreateHeading(text, target) {
  for (const line of String(text || "").split("\n")) {
    const m = line.match(/^###\s+`?([^\s`(]+)`?(.*)$/);
    if (!m) continue;
    if (!createTargetPathsMatch(m[1], target)) continue;
    if (parseCreateHeadingPath(line) !== null) continue;
    return line.replace(/\s+$/, "");
  }
  return null;
}

function diagnoseCreateTarget(body, target) {
  const text = String(body || "");
  const directives = [];
  DIRECTIVE_LINE_RE.lastIndex = 0;
  let m;
  while ((m = DIRECTIVE_LINE_RE.exec(text)) !== null) {
    directives.push({ path: (m[1] || m[2]).trim(), index: m.index, end: m.index + m[0].length });
  }
  const mine = directives.find((d) => createTargetPathsMatch(d.path, target));
  if (mine) {
    // The directive's ### section ends at the next `### ` line.
    const nextSection = text.slice(mine.end).search(/^###\s/m);
    const sectionEnd = nextSection === -1 ? text.length : mine.end + nextSection;
    const rest = text.slice(mine.end, sectionEnd);
    const fenceAt = rest.indexOf("```");
    const heading = nearestHeadingBefore(text, mine.index);
    const where = heading ? `the "${heading}" section` : "the body before the first ### heading";
    if (fenceAt !== -1) {
      const other = directives.find((d) => d !== mine && d.index > mine.index && d.index < mine.end + fenceAt);
      if (other) {
        return {
          shape: "c",
          text: `The create directive for ${target} in ${where} is followed by another create directive (${other.path}) before any fenced block, so that fence belongs to ${other.path} and ${target} has none. Use one fence per directive: put a fenced block of real content directly after the directive for ${target}, or add a "### ${target}" section holding it.`,
        };
      }
    }
    return {
      shape: "b",
      text: `A create directive for ${target} was found in ${where}, but that section has no fenced block after it. Put a fenced block of real file content directly after the directive in that section, or add a "### ${target}" section holding the fence.`,
    };
  }
  const headingSection = text.split(/^(?=###\s)/m).find((sec) => parseCreateHeadingPath(sec.split("\n", 1)[0]) === target);
  if (headingSection !== undefined) {
    return {
      shape: "d",
      text: `There is no create directive for ${target}; a "### ${target}" section exists but has no fenced block. Add a fenced block of real file content in that section.`,
    };
  }
  // backlog.fix.create-target-grammar-drift-refine-and-po-prompt — a `### ` heading that names
  // the target but carries a tail parseCreateHeadingPath rejects (e.g. an em-dash then "create")
  // binds no block. Name that heading and the accepted forms instead of the generic advice. The
  // grammar is NOT widened: the heading still binds nothing.
  const unsupported = findUnsupportedCreateHeading(text, target);
  if (unsupported !== null) {
    return {
      shape: "f",
      text: `The heading "${unsupported}" names ${target} but its trailing text is not an accepted create-heading form, so no fenced block binds to ${target}. Accepted forms: "### ${target}", "### ${target} (create)", "### ${target} (create file)" or "### ${target} (new file)" (the path may be wrapped in backticks), with nothing else on the line, followed directly by a fenced block of real file content.`,
    };
  }
  return {
    shape: "e",
    text: `There is no create directive for ${target} and no "### ${target}" section in the story body. Add a "### ${target}" section holding a fenced block of real file content.`,
  };
}

/**
 * Shared create-target readiness predicate for ONE create target (a missing path that has a
 * directive or op:create). Returns the `create_target_no_authorable_block` issue, or null
 * when an authorable block binds to the target.
 *
 * Exported so rks_arch_verdict runs the SAME predicate plan_ready runs — the two gates must
 * not disagree about buildability (backlog.fix.arch-verdict-enforces-plan-ready-create-gate).
 */
export function createTargetNoAuthorableBlockIssue(createFileBlocks, target, { body, declaredCreatePaths } = {}) {
  // Both extractors key their Maps on the path EXACTLY as written in the body, while
  // the directive match is suffix-tolerant. Look the block up the SAME way, or a
  // story whose fence path differs in prefix from its frontmatter path is falsely
  // blocked — a false positive that would wedge projects harder than the bug this
  // check exists to catch. Never `createFileBlocks.has(target)`.
  const blockKey = findMatchingCreateTargetPath(createFileBlocks.keys(), target);
  // isSynthesizedBody(undefined, …) is false, so a missing block and a placeholder-only
  // block fail through the same branch. A fence is necessary but not sufficient.
  if (isSynthesizedBody(blockKey === undefined ? undefined : createFileBlocks.get(blockKey), target)) {
    return null;
  }
  // With the body, name the actual shape (a)-(e); without it (legacy two-argument callers),
  // keep the generic advice. ONE issue literal either way — the check id is raised once.
  let message = `Create target has a directive but no authorable code block: ${target}`;
  let suggestion = `Add a fenced code block containing real file content immediately after "// CREATE FILE: ${target}" (same "###" section), or under a "### ${target}" heading. A directive alone leaves the planner to author the file from prose, which fails with failureClass "structural" and cannot be refined.`;
  if (body !== undefined) {
    // (a) a block bound, so it failed only because it is placeholder-only.
    const d = blockKey !== undefined
      ? { shape: "a", text: `The fenced block for ${target} holds only placeholder content. Replace it with real file content: valid JSON, or a module with a genuine import or export.` }
      : diagnoseCreateTarget(body, target);
    message = `Create target has no authorable code block (${d.shape}): ${d.text}`;
    suggestion = d.text;
  }
  return {
    check: "create_target_no_authorable_block",
    file: target,
    message,
    suggestion,
  };
}

/**
 * The ONE story target selector (backlog.fix.target-extraction-prose-bullets-read-as-paths,
 * choice 1D). plan_ready, the ARCH gate (findCreateTargetNoAuthorableBlockIssues) and the
 * planner (planner-context.mjs gatherTargetContext, llm/planner.mjs runLlmPlanner) all obtain
 * their target set here, so they cannot select different sets.
 *
 * - frontmatter.targetFiles non-empty (after normalizeTargetFiles): those paths are the ONLY
 *   targets; body bullets are ignored.
 * - otherwise: path-leading bullets under ## Target Files / ## Targets in `body`.
 *
 * Returns an array of unique paths. It also carries `omittedBodyTargets`: the path-leading body
 * bullets absent from a non-empty frontmatter set (always [] when frontmatter is empty), which
 * runPlanReadyTool reports as the non-blocking body_target_not_in_frontmatter warning. This is
 * the file's single body-bullet parse site.
 *
 * @param {{ frontmatter?: object, body?: string }} args
 * @returns {string[] & { omittedBodyTargets: string[] }}
 */
export function selectStoryTargets({ frontmatter, body } = {}) {
  const fmPaths = [...new Set(normalizeTargetFiles(frontmatter?.targetFiles).map(t => t.path))];
  const bodyPaths = parseTargetsFromMarkdown(body || "");
  let selected;
  let omitted;
  if (fmPaths.length > 0) {
    const fmSet = new Set(fmPaths);
    selected = fmPaths;
    omitted = bodyPaths.filter(p => !fmSet.has(p));
  } else {
    selected = [...new Set(bodyPaths)];
    omitted = [];
  }
  const result = [...selected];
  Object.defineProperty(result, "omittedBodyTargets", { value: omitted, enumerable: false });
  return result;
}

/**
 * Story-level form of the shared predicate: every `create_target_no_authorable_block` issue
 * plan_ready raises for this note, in the same order. Target selection mirrors
 * runPlanReadyTool's existence loop exactly — targets from selectStoryTargets, absent on disk
 * under projectRoot, declared create by op:create or a body directive — and the block check
 * is createTargetNoAuthorableBlockIssue. No other plan_ready check is evaluated here.
 *
 * Deliberately not wrapped in a try/catch: a failure must surface to the caller rather than
 * be read as "no issues".
 */
export function findCreateTargetNoAuthorableBlockIssues({ frontmatter, body, projectRoot }) {
  const normalizedTargets = normalizeTargetFiles(frontmatter?.targetFiles);
  const fmCreateFiles = new Set(
    normalizedTargets
      .filter(t => t.op === 'create' || t.action === 'CREATE' || t.create === true)
      .map(t => t.path)
  );
  const allTargets = Array.from(selectStoryTargets({ frontmatter, body }));
  const createFileDirectives = extractCreateFileDirectives(body || "");
  const createFileBlocks = buildCreateFileBlocks(body, fmCreateFiles);
  const found = [];
  for (const target of allTargets) {
    if (fs.existsSync(path.resolve(projectRoot, target))) continue;
    const hasDirective =
      fmCreateFiles.has(target) || createFileDirectives.some((d) => createTargetPathsMatch(d, target));
    if (!hasDirective) continue;
    const issue = createTargetNoAuthorableBlockIssue(createFileBlocks, target, { body: body || "", declaredCreatePaths: fmCreateFiles });
    if (issue) found.push(issue);
  }
  return found;
}

/**
 * Test static analysis of an AUTHORED test-file create block
 * (backlog.fix.plan-ready-static-analysis-on-authored-test-blocks). Runs the SAME
 * analyzeTestContent rks_exec's test_quality gate runs, whole-file. Null when the target is
 * not a test file, no authorable block binds (create_target_no_authorable_block owns that
 * case), or the analysis reports no blocking finding.
 */
export function createTestBlockStaticAnalysisIssue(createFileBlocks, target) {
  if (!LAYER_D_TEST_FILE_PATTERN.test(target)) return null;
  const blockKey = findMatchingCreateTargetPath(createFileBlocks.keys(), target);
  if (blockKey === undefined) return null;
  const block = createFileBlocks.get(blockKey);
  if (!isSynthesizedBody(block, target)) return null;
  const result = analyzeTestContent(block, target);
  if (result.ok) return null;
  const findings = result.issues
    // The analyzer's own blocking rule, not a copy of it: a copy here would drop an issue that
    // blocks regardless of change (unrecognised_test_form) while result.ok stays false.
    .filter(isBlocking)
    .map((i) => ({ type: i.type, line: i.line ?? null, message: i.message ?? "" }));
  const named = findings.map((f) => `${f.type}${f.line ? ` (block line ${f.line})` : ""}`).join(", ");
  return {
    check: "create_test_block_static_analysis",
    file: target,
    message: `Authored test block for ${target} fails rks_exec's test static analysis: ${named}`,
    suggestion: `Fix the fenced block for ${target} so analyzeTestContent reports no blocking finding; rks_exec runs the same analysis and will refuse it.`,
    findings,
  };
}

/**
 * Story-level form: every create_test_block_static_analysis issue plan_ready raises for this
 * note. Target selection mirrors findCreateTargetNoAuthorableBlockIssues exactly.
 */
export function findCreateTestBlockStaticAnalysisIssues({ frontmatter, body, projectRoot }) {
  const normalizedTargets = normalizeTargetFiles(frontmatter?.targetFiles);
  const fmCreateFiles = new Set(
    normalizedTargets
      .filter(t => t.op === 'create' || t.action === 'CREATE' || t.create === true)
      .map(t => t.path)
  );
  const createFileDirectives = extractCreateFileDirectives(body || "");
  const createFileBlocks = buildCreateFileBlocks(body, fmCreateFiles);
  const found = [];
  for (const target of Array.from(selectStoryTargets({ frontmatter, body }))) {
    if (fs.existsSync(path.resolve(projectRoot, target))) continue;
    const hasDirective =
      fmCreateFiles.has(target) || createFileDirectives.some((d) => createTargetPathsMatch(d, target));
    if (!hasDirective) continue;
    const issue = createTestBlockStaticAnalysisIssue(createFileBlocks, target);
    if (issue) found.push(issue);
  }
  return found;
}

// backlog.fix.create-block-cut-short-refused-before-build — extractCreateFileBlocks and
// parseImplementationCodeBlocks close a fenced block at the FIRST three-backtick sequence anywhere,
// mid-line included, so a create block whose code holds one is bound cut short. Build writes and
// the ship check compares that short text, and the divergence surfaced only at
// rks_guardrails_review_preview. This check refuses the story at readiness instead. No option,
// marker, environment variable or project.json key skips it.
const CUT_SHORT_FENCE_SEQ = "`".repeat(3);
const CUT_SHORT_FENCE_OPEN = new RegExp("^[ \\t]*" + CUT_SHORT_FENCE_SEQ + "[\\w.+-]*[ \\t]*$");
const CUT_SHORT_FENCE_CLOSE = new RegExp("^[ \\t]*" + CUT_SHORT_FENCE_SEQ + "[ \\t]*$");

/**
 * Line scan of `text`: every line holding a three-backtick sequence must be a whole fence line
 * (outside a fence an opener, the backticks plus an optional language tag; inside one a bare
 * closer), every opened fence must close, and no fence may open after the first one has closed.
 * The text starts at the line that opens the bound create block (see boundCreateBlockScanTexts
 * for where it ends), so a later fence is either a second, unbound block or the tail of that
 * block after an even number of inner bare fence lines, which pair up and would otherwise pass. Returns one { kind, text } per problem, in line
 * order; kinds: backticks_outside_fence_line, backticks_inside_fence, fence_after_block,
 * unclosed_fence. Empty means well formed.
 */
export function fenceCutShortProblems(text) {
  const problems = [];
  const lines = String(text ?? "").split("\n");
  let openAt = -1;
  let closedOnce = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (!line.includes(CUT_SHORT_FENCE_SEQ)) continue;
    if (openAt < 0) {
      if (CUT_SHORT_FENCE_OPEN.test(line)) {
        if (closedOnce) problems.push({ kind: "fence_after_block", text: line });
        openAt = i;
        continue;
      }
      problems.push({ kind: "backticks_outside_fence_line", text: line });
    } else if (CUT_SHORT_FENCE_CLOSE.test(line)) {
      openAt = -1;
      closedOnce = true;
    } else {
      problems.push({ kind: "backticks_inside_fence", text: line });
    }
  }
  if (openAt >= 0) problems.push({ kind: "unclosed_fence", text: lines[openAt].replace(/\r$/, "") });
  return problems;
}

// The two create-directive forms extractCreateFileBlocks binds (comment form anywhere on a line,
// heading form line-anchored), with the path captured in group 1 or group 2.
const CUT_SHORT_DIRECTIVE = String.raw`\/\/\s*CREATE\s+FILE:\s*(\S+)|^[^\S\n]*#{2,3}\s*CREATE\s+FILE:\s*(\S+)`;

/**
 * Start of the fence opener directly before a bound block that begins at `blockAt` in `section`,
 * else -1. The opener shape is the one the extractors bind: the three-backtick sequence, a run of
 * word characters ([A-Za-z0-9_], a language tag or nothing), then the newline right before the
 * block, with no line-start anchor. This is a literal scan. A RegExp is never built from block text,
 * because such a RegExp grows with the block and the engine refuses one past its size limit
 * (backlog.fix.fence-cut-short-check-regex-too-large).
 */
function cutShortOpenerStart(section, blockAt) {
  const newline = blockAt - 1;
  if (newline < 0 || section[newline] !== "\n") return -1;
  let tagStart = newline;
  while (tagStart > 0 && /\w/.test(section[tagStart - 1])) tagStart--;
  const start = tagStart - CUT_SHORT_FENCE_SEQ.length;
  if (start < 0 || section.slice(start, tagStart) !== CUT_SHORT_FENCE_SEQ) return -1;
  return start;
}

/**
 * The path an occurrence of a bound block at `at` in `section` is attributed to: the last create
 * directive before it in the section, else the section heading (`### Target: <path>`, or a
 * `### <path>` heading as parseCreateHeadingPath reads it), else null.
 */
function cutShortOccurrenceOwner(section, at) {
  const directive = new RegExp(CUT_SHORT_DIRECTIVE, "gim");
  const prefix = section.slice(0, at);
  let owner = null;
  let d;
  while ((d = directive.exec(prefix)) !== null) owner = (d[1] ?? d[2]).trim();
  if (owner !== null) return owner;
  const heading = section.split("\n", 1)[0];
  const targetHeading = heading.match(/^###\s+Target:\s*(\S+)/i);
  return targetHeading ? targetHeading[1].trim() : parseCreateHeadingPath(heading);
}

/**
 * The texts a bound create block is checked over, one per place the block is bound in the body.
 * Each occurrence is located by the extractors' own shape (a fence opener, the bound text, the
 * closing sequence), never by a bare indexOf, so two byte-identical blocks are told apart: an
 * occurrence is attributed by cutShortOccurrenceOwner within its `###` section (split as
 * extractCreateFileBlocks splits), and only the occurrences attributed to `target` are scanned.
 * When none is attributed to it, every occurrence is scanned (fail closed). Each text runs from
 * the line that opens the occurrence to the end of its section, or to the line of the first later
 * create directive that names a DIFFERENT frontmatter op:create target: several directives under
 * one heading, each followed by its own fence, is a shape the extractor binds one fence per
 * directive, so the next target's block is not part of this one. A directive naming any other
 * path does not end the text. Empty when the block cannot be located; the caller treats that as a
 * problem, never as a pass.
 */
export function boundCreateBlockScanTexts(body, block, target, fmCreateFiles = new Set()) {
  const text = String(body ?? "");
  if (typeof block !== "string" || block.length === 0) return [];
  // Literal occurrence search: the bound text followed by the closing sequence, preceded by an
  // opener (cutShortOpenerStart). It finds the same occurrences, with the same at/end, as the
  // RegExp it replaces, overlapping ones included, and does not grow with the block.
  const needle = block + CUT_SHORT_FENCE_SEQ;
  const found = [];
  for (const section of text.split(/^(?=###\s)/m)) {
    let blockAt = section.indexOf(needle);
    while (blockAt !== -1) {
      const at = cutShortOpenerStart(section, blockAt);
      if (at !== -1) {
        found.push({ section, at, end: blockAt + needle.length, owner: cutShortOccurrenceOwner(section, at) });
      }
      blockAt = section.indexOf(needle, blockAt + 1);
    }
  }
  const owned = found.filter((o) => o.owner !== null && createTargetPathsMatch(o.owner, target));
  const chosen = owned.length > 0 ? owned : found;
  const otherCreateTargets = Array.from(fmCreateFiles).filter((p) => !createTargetPathsMatch(p, target));
  return chosen.map(({ section, at, end }) => {
    const start = section.lastIndexOf("\n", at - 1) + 1;
    const directive = new RegExp(CUT_SHORT_DIRECTIVE, "gim");
    directive.lastIndex = end;
    let stop = section.length;
    let d;
    while ((d = directive.exec(section)) !== null) {
      const named = (d[1] ?? d[2]).trim();
      if (!createTargetPathsMatch(named, target) && otherCreateTargets.some((p) => createTargetPathsMatch(named, p))) {
        stop = section.lastIndexOf("\n", d.index - 1) + 1;
        break;
      }
    }
    return section.slice(start, stop);
  });
}

/**
 * One create_block_fence_cut_short issue for `target`, or null. Null when no block binds
 * (create_target_no_authorable_block owns that case) or the scan finds no problem.
 */
export function createBlockFenceCutShortIssue(createFileBlocks, target, body, fmCreateFiles = new Set()) {
  const blockKey = findMatchingCreateTargetPath(createFileBlocks.keys(), target);
  if (blockKey === undefined) return null;
  const scans = boundCreateBlockScanTexts(body, createFileBlocks.get(blockKey), target, fmCreateFiles);
  const problems = scans.length === 0
    ? [{ kind: "block_not_located", text: null }]
    : scans.flatMap((scan) => fenceCutShortProblems(scan));
  if (problems.length === 0) return null;
  const named = problems.map((p) => (p.text === null ? p.kind : p.kind + ": " + JSON.stringify(p.text))).join("; ");
  return {
    check: "create_block_fence_cut_short",
    file: target,
    message: "The approved create block for " + target + " would be cut short when Build or the ship check reads it: the create-block extractors close a fenced block at the first three-backtick sequence. Found " + named + ".",
    suggestion: "Rewrite the fenced block for " + target + " so no line inside it holds a three-backtick sequence (build one in code by concatenation or repeat), close it with a line holding only the fence, and keep three-backtick sequences, a second fenced block included, out of the rest of its ### section up to the next create directive for another frontmatter op:create target. Otherwise rks_guardrails_review_preview halts the build on approved_block_divergence.",
    problems,
  };
}

/**
 * Story-level form: every create_block_fence_cut_short issue for this note. Target selection
 * mirrors findCreateTestBlockStaticAnalysisIssues, except that a target already on disk is NOT
 * skipped: the ship check compares every op create target, so this check covers every one.
 * Deliberately not wrapped in a try/catch: a failure must surface, never read as "no issues".
 */
export function findCreateBlockFenceCutShortIssues({ frontmatter, body }) {
  const normalizedTargets = normalizeTargetFiles(frontmatter?.targetFiles);
  const fmCreateFiles = new Set(
    normalizedTargets
      .filter(t => t.op === 'create' || t.action === 'CREATE' || t.create === true)
      .map(t => t.path)
  );
  const createFileDirectives = extractCreateFileDirectives(body || "");
  const createFileBlocks = buildCreateFileBlocks(body, fmCreateFiles);
  const found = [];
  for (const target of Array.from(selectStoryTargets({ frontmatter, body }))) {
    const hasDirective =
      fmCreateFiles.has(target) || createFileDirectives.some((d) => createTargetPathsMatch(d, target));
    if (!hasDirective) continue;
    const issue = createBlockFenceCutShortIssue(createFileBlocks, target, body || "", fmCreateFiles);
    if (issue) found.push(issue);
  }
  return found;
}

/**
 * Story-level overlap check (backlog.fix.authored-edit-blocks-overlap-unchecked-before-build).
 * Runs rks_plan_review's OWN checkOverlappingEditRegions on the story's authored edits, one
 * pseudo-step per block, so plan_ready, the ARCH gate and plan review cannot disagree about an
 * overlap the story alone determines. Edits come from extractExplicitEdits (the planner's
 * extractor), which drops identity blocks only in the @@SEARCH/@@REPLACE/@@END form; identity
 * edits in other forms are inputs. A target absent from disk is not filtered: the line-range
 * check is inert without the file, the dependent-output check still runs. Blocking.
 * Not wrapped in try/catch: a failure must surface, never read as "no issues".
 */
export function findAuthoredEditOverlapIssues({ frontmatter, body, projectRoot }) {
  const allTargets = Array.from(selectStoryTargets({ frontmatter, body }));
  const edits = extractExplicitEdits(body || "", projectRoot, allTargets).filter(
    (e) => typeof e?.file === "string" && typeof e?.search === "string" && typeof e?.replace === "string"
  );
  const steps = edits.map((e, i) => ({
    action: "search_replace",
    path: e.file,
    order: i + 1,
    title: `Authored @@SEARCH block ${i + 1}`,
    edits: [{ search: e.search, replace: e.replace }],
  }));
  // backlog.fix.gate-excerpts-withhold-protected-paths: a file the content egress policy refuses is not
  // opened to place its blocks. Two or more authored blocks on one such file cannot be shown not to
  // overlap, so that file is refused here (blocking), the same whatever it holds.
  const withheldPaths = typeof projectRoot === "string" && projectRoot !== ""
    ? new Set(steps.map((s) => s.path).filter((p) => !contentEgressDecision(projectRoot, p).allowed))
    : new Set();
  const unverifiable = [...withheldPaths]
    .filter((file) => steps.filter((s) => s.path === file).length > 1)
    .map((file) => ({
      check: "authored_blocks_overlap",
      file,
      contentWithheld: true,
      message: `Story's own authored edit blocks on ${file} cannot be checked for overlap: it is a protected path, which rks does not open`,
      suggestion: `Merge the authored blocks for ${file} into one block, or remove the protected file from targetFiles.`,
    }));
  const openedSteps = steps.filter((s) => !withheldPaths.has(s.path));
  return [...unverifiable, ...checkOverlappingEditRegions({ steps: openedSteps }, projectRoot).map((issue) => ({
    check: "authored_blocks_overlap",
    file: issue.file,
    message: `Story's own authored edit blocks overlap: ${issue.message}`,
    suggestion: `Merge the overlapping authored @@SEARCH blocks for ${issue.file} into one block covering the whole affected region. rks_plan_review refuses the same overlap as overlapping_edit_regions.`,
  }))];
}

/**
 * backlog.fix.anchor-only-edit-story-reaches-build — story-level form of the anchor-only rule:
 * one blocking anchor_only_edit_target issue per existing edit target that carries no approved
 * change. The verdict is findAnchorOnlyEditTargets (guardrails-audit.mjs), the predicate
 * rks_guardrails_off refuses on, so rks_plan_ready, rks_arch_verdict, rks_test_block_check and
 * rks_guardrails_off give one answer. The message names the story, the target and each anchor-only
 * block labelled with that target (its first SEARCH line). No marker exempts a target, the
 * refine-anchor marker included.
 *
 * Deliberately not wrapped in a try/catch: a failure must surface to the caller rather than
 * be read as "no issues".
 */
export function findAnchorOnlyEditTargetIssues({ frontmatter, body, projectRoot }) {
  const storyId = typeof frontmatter?.id === "string" && frontmatter.id.length > 0 ? frontmatter.id : "(story id not recorded)";
  const authored = extractAuthoredBlocks(body || "");
  return findAnchorOnlyEditTargets({ frontmatter, body, projectRoot }).map(({ path: target }) => {
    const anchors = authored
      // A label is compared after removing any leading "./", as approvedBlockPlainPath normalises the target, so the
      // message attributes the same blocks the predicate does whatever path form the heading uses.
      .filter((b) => typeof b.label === "string" && b.label.replace(/^(?:\.\/)+/, "") === target
        && b.replace !== null && b.replace !== undefined
        && String(b.search ?? "").trimEnd() === String(b.replace).trimEnd())
      .map((b) => JSON.stringify(String(b.search ?? "").split("\n")[0]));
    const found = anchors.length > 0
      ? `its block(s) for this target are anchor-only (SEARCH equal to REPLACE): ${anchors.join("; ")}`
      : "no SEARCH/REPLACE block attributed to this target has a REPLACE that differs from its SEARCH (no block, a SEARCH with no REPLACE, or anchor-only blocks)";
    return {
      check: "anchor_only_edit_target",
      file: target,
      message: `Story ${storyId} approves no change to existing edit target "${target}": ${found}.`,
      suggestion: `Amend ${storyId} through PO so ${target} carries its full change as SEARCH/REPLACE blocks whose REPLACE differs from SEARCH, then re-run QA and ARCH. Anchor-only blocks and the refine-anchor marker do not satisfy this check.`,
    };
  });
}

/**
 * backlog.fix.unobservable-test-file-refused-before-build — story-level form of the testFiles rule: one
 * blocking test_file_unobservable issue per testFiles entry the ship's full-suite gate could not observe
 * (no vitest tier selects it), and one, with file "testFiles", for a testFiles that is not a list. The
 * verdict is findUnobservableTestFiles (guardrails-audit.mjs), the predicate rks_guardrails_off refuses
 * on, so rks_plan_ready, rks_arch_verdict, rks_test_block_check and rks_guardrails_off give one answer.
 * The message names the story, the entry and the reason; a story with no testFiles key raises nothing.
 *
 * Deliberately not wrapped in a try/catch: a failure must surface to the caller rather than be read
 * as "no issues".
 */
export function findTestFileUnobservableIssues({ frontmatter, projectRoot }) {
  const storyId = typeof frontmatter?.id === "string" && frontmatter.id.length > 0 ? frontmatter.id : "(story id not recorded)";
  const check = "test_file_unobservable";
  const suggestion = "Amend " + storyId + " through QA so testFiles is a list in which every entry is a test file a vitest tier selects "
    + "(under tests/unit/, a direct child of tests/, under tests/integration/, or under tests/e2e/ when vitest.config.e2e.mjs exists), then re-run ARCH.";
  return findUnobservableTestFiles({ frontmatter, projectRoot }).map((e) => (e.path === null
    ? {
      check,
      file: "testFiles",
      reason: e.reason,
      message: "Story " + storyId + " has a testFiles that is not a list (" + e.error + "), so the tests the ship's full-suite gate must observe cannot be located.",
      suggestion,
    }
    : {
      check,
      file: e.path,
      reason: e.reason,
      message: "Story " + storyId + " lists testFiles entry \"" + e.path + "\" (" + e.reason + "), which the ship's full-suite gate cannot observe, "
        + "so the ship would halt at full_suite_gate (full_suite_gate_path_unobserved) after the work is done.",
      suggestion,
    }));
}

/**
 * backlog.fix.required-test-not-authored-before-build — every test the story's requirementCoverage
 * names must already exist, before Build, in its testFile on disk or in the story body: the create
 * block for that testFile, or the REPLACE (or added code) of an authored block labelled with it.
 * A named test in neither place would be written by whoever builds the story, unreviewed until
 * rks_guardrails_review_preview refuses it as approved_block_divergence. BLOCKING, one issue per
 * entry that fails.
 *
 * Presence: the entry's path ("describe > ... > title") must split at " > " boundaries into pieces
 * that each appear as a whole quoted string literal (double, single or backtick quotes) in the
 * union of the testFile on disk and the story's authored text for it. A title the source does not
 * hold as a plain literal (escaped quotes, interpolation, a computed title) is not found: fail
 * closed. The disk text is not used when the story declares the testFile op:create (the create
 * block replaces it), when the path is absolute or resolves outside projectRoot, or when the content
 * egress policy withholds it. An entry without a non-empty testFile and path names no test and is
 * refused; so is a requirementCoverage that is not an array. A story with no requirementCoverage
 * names no test and raises nothing here (map completeness is enforced at rks_exec plan admission).
 *
 * Deliberately not wrapped in a try/catch: a failure must surface to the caller rather than be read
 * as "no issues".
 */
export function findRequiredTestNotAuthoredIssues({ frontmatter, body, projectRoot }) {
  const coverage = frontmatter?.requirementCoverage;
  if (coverage === undefined || coverage === null) return [];
  const storyId = typeof frontmatter?.id === "string" && frontmatter.id.length > 0 ? frontmatter.id : "(story id not recorded)";
  const check = "required_test_not_authored";
  const amend = "Amend " + storyId + " through QA so every requirementCoverage entry names a test that is on disk or authored in the story, then re-run ARCH.";
  if (!Array.isArray(coverage)) {
    return [{
      check,
      file: "requirementCoverage",
      message: "Story " + storyId + " has a requirementCoverage that is not an array, so the tests it names cannot be located.",
      suggestion: amend,
    }];
  }
  const plain = (p) => String(p).trim().replace(/^(?:\.\/)+/, "");
  const normalizedTargets = normalizeTargetFiles(frontmatter?.targetFiles);
  const fmCreateFiles = new Set(
    normalizedTargets
      .filter(t => t.op === 'create' || t.action === 'CREATE' || t.create === true)
      .map(t => t.path)
  );
  const createPlain = new Set([...fmCreateFiles].map(plain));
  const createFileBlocks = buildCreateFileBlocks(body, fmCreateFiles);
  const authored = extractAuthoredBlocks(body || "");
  const root = typeof projectRoot === "string" && projectRoot !== "" ? path.resolve(projectRoot) : null;
  const sources = new Map();
  const sourceFor = (testFile) => {
    if (sources.has(testFile)) return sources.get(testFile);
    const parts = [];
    if (root !== null && !createPlain.has(testFile) && !path.isAbsolute(testFile)) {
      const abs = path.resolve(root, testFile);
      if (abs.startsWith(root + path.sep) && contentEgressDecision(root, testFile).allowed
        && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        parts.push(fs.readFileSync(abs, "utf8"));
      }
    }
    const blockKey = findMatchingCreateTargetPath(createFileBlocks.keys(), testFile);
    if (blockKey !== undefined) parts.push(String(createFileBlocks.get(blockKey)));
    for (const b of authored) {
      if (typeof b.label !== "string" || plain(b.label) !== testFile) continue;
      if (typeof b.replace === "string") parts.push(b.replace);
      if (typeof b.newCode === "string") parts.push(b.newCode);
    }
    const text = parts.join("\n");
    sources.set(testFile, text);
    return text;
  };
  const quotes = ["\"", "'", "\u0060"];
  const hasLiteral = (text, title) => title.length > 0 && quotes.some((q) => text.includes(q + title + q));
  const partitions = (text, pieces, from) => {
    if (from === pieces.length) return true;
    for (let to = from + 1; to <= pieces.length; to++) {
      if (hasLiteral(text, pieces.slice(from, to).join(" > ")) && partitions(text, pieces, to)) return true;
    }
    return false;
  };
  const found = [];
  coverage.forEach((entry, position) => {
    const rawFile = entry !== null && typeof entry === "object" ? entry.testFile : undefined;
    const rawPath = entry !== null && typeof entry === "object" ? entry.path : undefined;
    const testFile = typeof rawFile === "string" ? plain(rawFile) : "";
    const testPath = typeof rawPath === "string" ? rawPath.trim() : "";
    if (testFile === "" || testPath === "") {
      found.push({
        check,
        file: testFile === "" ? "requirementCoverage" : testFile,
        position,
        message: "Story " + storyId + " requirementCoverage entry " + position + " names no test: it needs a non-empty testFile and path.",
        suggestion: amend,
      });
      return;
    }
    if (partitions(sourceFor(testFile), testPath.split(" > "), 0)) return;
    found.push({
      check,
      file: testFile,
      position,
      index: entry.index,
      path: testPath,
      message: "Story " + storyId + " requires the test \"" + testPath + "\" in " + testFile + " (requirementCoverage entry " + position + "), but it exists neither in that file on disk nor in an authored block for it in the story, so the builder would write it unreviewed.",
      suggestion: "Amend " + storyId + " through QA: write the test out in the story, in the create block for " + testFile + " or in a SEARCH/REPLACE block labelled " + testFile + " whose REPLACE holds it under exactly the titles in \"" + testPath + "\", then re-run ARCH.",
    });
  });
  return found;
}

/**
 * backlog.fix.server-import-parity-refused-before-build — story-level server.mjs import parity: one
 * blocking server_import_parity issue per server handler module whose static import bindings, after the
 * story's own authored blocks are applied, are not mirrored by packages/mcp-rks/src/server.mjs (after
 * its blocks too). Edits come from extractExplicitEdits, the extractor findAuthoredEditOverlapIssues
 * uses. rks_plan_ready, rks_arch_verdict and rks_test_block_check all run this one predicate.
 * Inert when projectRoot holds no server.mjs. Not wrapped in try/catch: a failure must surface.
 */
export function findServerImportParityIssues({ frontmatter, body, projectRoot }) {
  const allTargets = Array.from(selectStoryTargets({ frontmatter, body }));
  const edits = extractExplicitEdits(body || "", projectRoot, allTargets);
  return checkServerImportParity({
    projectRoot,
    edits,
    isWithheld: (rel) => typeof projectRoot === "string" && projectRoot !== "" && !contentEgressDecision(projectRoot, rel).allowed,
  });
}

/**
 * backlog.feat.plan-ready-runs-authoring-guards — the story's targets as they will be once built: an existing
 * target is its on-disk content with the story's authored SEARCH/REPLACE edits (extractExplicitEdits, the
 * extractor findAuthoredEditOverlapIssues uses) applied in authored order exactly as rks_exec's
 * applySearchReplace (step-apply.mjs) applies a step's edits: each SEARCH is matched by the shared
 * findPatternOccurrences against the content as edited so far, must match exactly once, and is replaced at the
 * one occurrence counted. An absent target is its authored create
 * block, looked up as createTestBlockStaticAnalysisIssue looks it up. Returns { files, incomplete }. A target
 * it cannot build in full is left out of files and listed in incomplete as { path, reason }, never dropped
 * silently: reason "protected" (the content egress policy refuses the path; it is never opened),
 * "search_not_found" (an authored SEARCH matches nowhere in the content as edited so far), "search_not_unique"
 * (it matches more than once there; applySearchReplace refuses both, so the built content would be wrong),
 * "not_a_file" (the path exists and is not a regular file) or "no_authored_content" (absent on disk with no
 * authored create block). readPlanReadyGate runs no SEARCH-presence check, so this list is how the QA and
 * ARCH gate learns that the guards did not see a target as it will be built.
 */
export function buildAuthoredTargetContents({ frontmatter, body, projectRoot }) {
  const allTargets = Array.from(selectStoryTargets({ frontmatter, body }));
  const fmCreateFiles = new Set(
    normalizeTargetFiles(frontmatter?.targetFiles)
      .filter((t) => t.op === "create" || t.action === "CREATE" || t.create === true)
      .map((t) => t.path)
  );
  const createFileBlocks = buildCreateFileBlocks(body, fmCreateFiles);
  const edits = extractExplicitEdits(body || "", projectRoot, allTargets).filter(
    (e) => typeof e?.file === "string" && typeof e?.search === "string" && typeof e?.replace === "string"
  );
  const files = [];
  const incomplete = [];
  for (const target of allTargets) {
    if (!contentEgressDecision(projectRoot, target).allowed) {
      incomplete.push({ path: target, reason: "protected" });
      continue;
    }
    const abs = path.resolve(projectRoot, target);
    let content;
    if (fs.existsSync(abs)) {
      if (!fs.statSync(abs).isFile()) {
        incomplete.push({ path: target, reason: "not_a_file" });
        continue;
      }
      content = fs.readFileSync(abs, "utf8");
      let searchFailure = null;
      for (const e of edits) {
        if (e.file !== target) continue;
        // As applySearchReplace (step-apply.mjs) applies an edit: the shared matcher decides presence and
        // uniqueness against the content as edited so far, and the edit lands at the one occurrence it counted.
        const occurrences = findPatternOccurrences(content, e.search);
        if (occurrences.count !== 1) {
          searchFailure = occurrences.count === 0 ? "search_not_found" : "search_not_unique";
          break;
        }
        const at = occurrences.offsets[0];
        content = content.slice(0, at) + e.replace + content.slice(at + e.search.length);
      }
      if (searchFailure) {
        incomplete.push({ path: target, reason: searchFailure });
        continue;
      }
    } else {
      const blockKey = findMatchingCreateTargetPath(createFileBlocks.keys(), target);
      if (blockKey !== undefined) content = createFileBlocks.get(blockKey);
    }
    if (typeof content === "string") files.push({ path: target, content });
    else incomplete.push({ path: target, reason: "no_authored_content" });
  }
  return { files, incomplete };
}

/**
 * backlog.feat.plan-ready-runs-authoring-guards — one blocking issue per finding of each authoring guard the
 * project lists under .rks/project.json fullSuiteGate.authoringGuards, run on buildAuthoredTargetContents.
 * rks_plan_ready, rks_test_block_check and rks_arch_verdict all call this, so a story that a tree-walking
 * guard test would fail at ship is refused while it is still being written. No configured guard: [] and
 * nothing is read or spawned. With a guard configured, the targets buildAuthoredTargetContents could not build
 * in full go to runAuthoringGuards as `incomplete`, which reports each one some guard would read as a blocking
 * authoring_guard_incomplete naming the path, reason and guards only (never content): a target a guard would read
 * and did not see must not read as a pass, and a target no guard reads (a protected non-test file such as
 * .env.example) is not refused for it. Not wrapped in try/catch: a failure surfaces, never reads as "no issues".
 */
export function findAuthoringGuardIssues({ frontmatter, body, projectRoot, spawn } = {}) {
  if (typeof projectRoot !== "string" || projectRoot === "") return [];
  const config = resolveAuthoringGuards(projectRoot);
  if (config.guards.length === 0 && !config.misconfigured) return [];
  const spawnOpt = spawn ? { spawn } : {};
  if (config.misconfigured) return runAuthoringGuards({ projectRoot, files: [], ...spawnOpt });
  const { files, incomplete } = buildAuthoredTargetContents({ frontmatter, body, projectRoot });
  return runAuthoringGuards({ projectRoot, files, incomplete, ...spawnOpt });
}

/**
 * backlog.fix.review-security-pattern-refused-before-build — one blocking review_security_pattern issue per
 * authored line that the review's block-tier security scan matches. rks_guardrails_review_preview and the ship
 * review run runPatternChecks (review.mjs) over the change's added lines with loadReviewPolicy(projectRoot); a
 * securityPatterns match there is a security_issue finding, and a block-severity one stops the ship. This runs
 * that same function, with that same policy's securityPatterns and nothing else, over the lines the story
 * authors: every line of each create block (buildCreateFileBlocks, as buildAuthoredTargetContents finds them)
 * and every REPLACE line of each extractExplicitEdits edit that its SEARCH does not already hold (a held line is
 * unchanged context in the built diff, which the review does not scan). Each line is scanned alone, as one added
 * line under a git-shaped section header naming its target, so each finding belongs to one line.
 * Every match is reported, and since backlog.fix.review-pattern-scan-file-attribution the review gives every
 * block-tier match block severity on every path, test files included, so each one reported here would stop
 * the ship. reviewSeverity records what the scan returned. Inert ([]) with no
 * projectRoot, or when the policy disables review, sets verdictMode "skip", leaves security_issue out of
 * blockCategories or has no securityPatterns: then the review cannot block on the match. The authored line is
 * never copied into the issue; the review's message names the pattern only. rks_plan_ready, rks_arch_verdict and
 * rks_test_block_check all run this one predicate. Not wrapped in try/catch: a failure surfaces, never "no issues".
 */
export function findReviewSecurityPatternIssues({ frontmatter, body, projectRoot }) {
  if (typeof projectRoot !== "string" || projectRoot === "") return [];
  const policy = loadReviewPolicy(projectRoot);
  if (policy.enabled === false || policy.verdictMode === "skip") return [];
  if (!Array.isArray(policy.blockCategories) || !policy.blockCategories.includes("security_issue")) return [];
  const patterns = Array.isArray(policy.securityPatterns) ? policy.securityPatterns : [];
  if (patterns.length === 0) return [];
  const scanPolicy = { securityPatterns: patterns };
  const storyId = typeof frontmatter?.id === "string" && frontmatter.id !== "" ? frontmatter.id : "the story";
  const allTargets = Array.from(selectStoryTargets({ frontmatter, body }));
  const fmCreateFiles = new Set(
    normalizeTargetFiles(frontmatter?.targetFiles)
      .filter((t) => t.op === "create" || t.action === "CREATE" || t.create === true)
      .map((t) => t.path)
  );
  const blocks = [];
  for (const [file, content] of buildCreateFileBlocks(body, fmCreateFiles)) {
    if (typeof content !== "string") continue;
    blocks.push({ file, blockKind: "create", blockIndex: null, lines: content.split("\n").map((text, i) => ({ text, blockLine: i + 1 })) });
  }
  const edits = extractExplicitEdits(body || "", projectRoot, allTargets).filter(
    (e) => typeof e?.file === "string" && typeof e?.search === "string" && typeof e?.replace === "string"
  );
  const editOrdinals = new Map();
  for (const e of edits) {
    const blockIndex = (editOrdinals.get(e.file) || 0) + 1;
    editOrdinals.set(e.file, blockIndex);
    const held = new Map();
    for (const l of e.search.split("\n")) held.set(l, (held.get(l) || 0) + 1);
    const lines = [];
    e.replace.split("\n").forEach((text, i) => {
      const n = held.get(text) || 0;
      if (n > 0) held.set(text, n - 1);
      else lines.push({ text, blockLine: i + 1 });
    });
    blocks.push({ file: e.file, blockKind: "replace", blockIndex, lines });
  }
  const issues = [];
  for (const { file, blockKind, blockIndex, lines } of blocks) {
    const where = blockKind === "create" ? "its create block" : "the REPLACE of its SEARCH/REPLACE block " + blockIndex;
    for (const { text, blockLine } of lines) {
      const diff = "diff --git a/" + file + " b/" + file + "\n--- a/" + file + "\n+++ b/" + file + "\n@@ -0,0 +1 @@\n+" + text;
      for (const f of runPatternChecks(diff, [], scanPolicy)) {
        if (f?.category !== "security_issue") continue;
        issues.push({
          check: "review_security_pattern",
          file,
          blockKind,
          blockLine,
          ...(blockIndex !== null ? { blockIndex } : {}),
          reviewSeverity: f.severity,
          message: file + ": line " + blockLine + " of " + where + " matches the review policy's block-tier security scan (" + f.message + "). rks_guardrails_review_preview and the ship review run this scan on the built change, and a match there can block the ship as security_issue.",
          suggestion: "Amend " + storyId + " so no single authored line matches the pattern (for example rename an identifier that contains the pattern's keyword, or assemble the matched text at runtime from parts), then re-run QA and ARCH. The review policy is not changed to admit it.",
        });
      }
    }
  }
  return issues;
}

// backlog.fix.governor-state-tool-admission-gaps — dispatch selection for the rks_plan_ready
// handler. Pure: true iff `session` is a non-null object whose flowType is anything other than
// 'story'. Only a story-flow (Build) Governor may let the readiness probe self-heal a stranded
// `executing` phase; every other flow (open, qa, ship, ops) gets the read-only probe. No session
// (no token, or an invalid one) returns false and keeps the default healing behaviour.
export function isPlanReadyReadOnly(session) {
  return session != null && typeof session === "object" && session.flowType !== "story";
}

export async function runPlanReadyTool({ projectId, problemId, projectRoot, readOnly = false, sinceArchCheck = storyChangedSinceArch }) {
  const issues = [];
  const warnings = [];

  // 1. Resolve and read the story file
  const notesDir = resolveNotesDir(projectRoot);
  const storyPath = path.join(notesDir, `${problemId}.md`);
  
  if (!fs.existsSync(storyPath)) {
    return { ready: false, issues: [{ check: "story_exists", message: `Story not found: ${problemId}` }] };
  }

  const content = fs.readFileSync(storyPath, "utf8");
  const { data: frontmatter, content: body } = parseFrontmatter(content);

  // 2. Check phase is valid for planning (not draft)
  let currentPhase = frontmatter.phase || "draft";

  // Self-heal a STALE `executing` phase: a test-failed rollback or interrupted exec can strand
  // the story at 'executing' (excluded from PLANNABLE_PHASES), wedging every re-plan with
  // state_transition_failed. If there is NO live exec run for this story, reset it to
  // 'arch-approved' so planning proceeds. If a run IS in flight, leave it — don't clobber a
  // live exec (the phase_status rejection below still fires).
  // NARROWED. Once rks_plan lands a DURABLE arch-approved → executing transition, a story
  // sits legitimately at 'executing' for the whole window between plan and exec — and an
  // unnarrowed self-heal would reset it right back, reopening the deadlock it was never
  // meant to cause. So also require that there is no fresh, UN-CONSUMED plan run.
  //
  // "Un-consumed" is the ABSENCE of exec-state.json, not the absence of a run directory.
  // findIncompleteRuns excludes terminal `failed`/`aborted` states, so a rolled-back or
  // interrupted exec leaves liveRun false but DOES leave exec-state.json behind — those
  // are exactly the stranding cases this heal exists for, and they still heal.
  //
  // Pure conjunction: strictly reduces when the reset fires, never widens it.
  if (currentPhase === PHASE_GATE_EXEC) {
    const liveRun = findIncompleteRuns(projectRoot).some((r) => r.state?.storyId === problemId);
    const freshUnconsumedRun = !liveRun && hasFreshUnconsumedPlanRun(projectRoot, problemId);
    if (!liveRun && !freshUnconsumedRun && readOnly) {
      // READ-ONLY probe (non-story callers): report the stranded condition, decided from the
      // same liveRun / freshUnconsumedRun observation, but never write the note. currentPhase
      // stays 'executing', so the phase_status issue below still fires — that is expected.
      warnings.push({
        check: "stale_executing_detected",
        message: "Story is stranded at 'executing' with no live exec run and no fresh un-consumed plan run. Read-only probe: phase NOT reset (a story-flow rks_plan_ready or rks_plan would reset it to 'arch-approved').",
      });
    } else if (!liveRun && !freshUnconsumedRun) {
      updateField(notesDir, problemId, "phase", "arch-approved");
      currentPhase = "arch-approved";
      warnings.push({
        check: "stale_executing_self_heal",
        message: "Story was stranded at 'executing' with no live exec run — reset to 'arch-approved' for re-planning.",
      });
    }
  }

  // backlog.fix.exec-start-reset-story-changed-since-arch: a current-version arch-approved story whose content
  // changed after ARCH recorded arch_subject is not plannable until ARCH re-runs. Read-only, so it applies in
  // readOnly mode too. FAILS CLOSED: a throw, or a result with no boolean `changed`, is a blocking issue with
  // failedClosed: true. An unversioned approval is ungated: a non-blocking warning, never an issue.
  let sinceArch;
  try {
    sinceArch = sinceArchCheck({ data: frontmatter, content: body }, problemId);
  } catch (err) {
    sinceArch = { changed: true, failedClosed: true, recorded: frontmatter?.arch_subject ?? null, current: null, message: `story_changed_since_arch check for ${problemId} could not run (${err?.message || err}); refusing (fail closed). Repair the note, then re-run /arch on ${problemId}.` };
  }
  if (!sinceArch || typeof sinceArch.changed !== "boolean") {
    sinceArch = { changed: true, failedClosed: true, recorded: frontmatter?.arch_subject ?? null, current: null, message: `story_changed_since_arch check for ${problemId} returned no verdict; refusing (fail closed). Re-run /arch on ${problemId}.` };
  }
  if (sinceArch.changed) {
    issues.push({
      check: "story_changed_since_arch",
      recordedSubject: sinceArch.recorded,
      currentSubject: sinceArch.current,
      failedClosed: sinceArch.failedClosed === true,
      message: sinceArch.message,
      suggestion: `Re-run /arch on ${problemId}`,
    });
  } else if (sinceArch.ungatedReason === "arch_subject_unversioned") {
    warnings.push({
      check: "arch_subject_ungated",
      message: `Story ${problemId} has an ARCH approval recorded before fingerprint version ${ARCH_SUBJECT_VERSION} (arch_subject_version absent), so the story_changed_since_arch plan/exec gate does not apply to it. Re-run /arch on ${problemId} to bring it under the gate.`,
    });
  }

  // backlog.feat.guard-change-refused-before-build (AC10, AC15, AC17, AC39, AC43): the guard check
  // runs here at EVERY phase, draft and ready included, so every caller of runPlanReadyTool gets it
  // (the rks_plan_ready handler, the worker-crash path, rks_plan's readiness gate, auto-analyze). Its
  // refusal is one more blocking issue; it never replaces an issue reported below. Read-only.
  // backlog.feat.system-file-signed-apply-rail: the clearance the guard check reads is kept for the
  // user-only target check below, so both judge the story by one read.
  let railClearance = null;
  const guardIssue = guardCheckIssue(projectRoot, problemId, (root, id) => {
    railClearance = checkGuardClearance(root, id);
    return railClearance;
  });
  if (guardIssue) issues.push(guardIssue);

  // backlog.fix.approved-story-refine-to-planner-note: refine output for an approved story lives in
  // notes/<storyId>.planner-note.md. Only a current planner note (same story, same arch_subject)
  // counts; a stale one is ignored.
  const plannerNote = readPlannerNote(projectRoot, problemId, { notesDir, storyFrontmatter: frontmatter });
  const plannerItems = plannerNote.stale ? [] : plannerNote.items;
  const plannerAnchorsByFile = new Map();
  const plannerContextFiles = new Set();
  for (const item of plannerItems) {
    if (item.kind === "anchor") {
      if (!plannerAnchorsByFile.has(item.path)) plannerAnchorsByFile.set(item.path, []);
      plannerAnchorsByFile.get(item.path).push(item.content);
    } else if (item.kind === "context") {
      plannerContextFiles.add(item.path);
    }
  }
  const plannerNoteIgnoreOffer = `Rerunning refine will not help. If a formatter rewrites planner notes, you may add "${PLANNER_NOTE_PRETTIER_IGNORE_LINE}" to .prettierignore, but only with the user's consent.`;
  if (!plannerNote.stale && plannerNote.orphanFences.length > 0) {
    issues.push({
      check: "planner_note_changed_by_hook",
      item: `tagged fence at line ${plannerNote.orphanFences.join(", ")} of the planner note body`,
      file: plannerNote.relPath,
      message: `The planner note ${plannerNote.relPath} has a tagged fence that is no longer part of a whole item. Something rewrote the note (for example a pre-commit formatter), so an item may be lost.`,
      suggestion: plannerNoteIgnoreOffer,
      ignoreLine: PLANNER_NOTE_PRETTIER_IGNORE_LINE,
    });
  }
  // Each planner-note anchor must still be in its file, byte for byte.
  // An anchor whose file changed since refine recorded it is planner_note_anchor_outdated (refine can
  // replace it); any other mismatch stays planner_note_changed_by_hook.
  let plannerAnchorsChecked = 0;
  const plannerAnchorFilesFound = new Set();
  const plannerGitCache = new Map();
  // backlog.fix.gate-excerpts-withhold-protected-paths: plan_ready never opens a file the content
  // egress policy refuses, neither in the worktree nor in git history. Each such file is skipped by
  // every check below that reads target content and is raised once, after 4b, as the blocking
  // search_target_withheld issue, which carries no lines, line numbers, counts or excerpts.
  const withheldFiles = new Map();
  const isWithheld = (file) => {
    if (withheldFiles.has(file)) return true;
    const decision = contentEgressDecision(projectRoot, file);
    if (decision.allowed) return false;
    withheldFiles.set(file, decision.reason);
    return true;
  };
  for (const [file, anchors] of plannerAnchorsByFile) {
    if (isWithheld(file)) continue;
    let text = null;
    try { text = fs.readFileSync(path.resolve(projectRoot, file), "utf8"); } catch { text = null; }
    for (const anchor of anchors) {
      plannerAnchorsChecked += 1;
      if (text !== null && anchor !== "" && text.includes(anchor)) {
        plannerAnchorFilesFound.add(file);
        continue;
      }
      const pattern = anchor.slice(0, 100) + (anchor.length > 100 ? "..." : "");
      if (text !== null && plannerNote.orphanFences.length === 0 && plannerAnchorOutdatedByFileChange(projectRoot, plannerNote, file, anchor, plannerGitCache)) {
        issues.push({
          check: "planner_note_anchor_outdated",
          item: `anchor: ${file}`,
          file,
          pattern,
          message: `The planner-note anchor for ${file} was in that file when refine recorded it, but ${file} has changed since and no longer contains it. Old anchor: ${pattern}`,
          suggestion: `Run refine for ${file} and apply add_search_pattern with a fresh anchor copied verbatim from ${file} as it is now. That replaces the old anchor in the planner note.`,
        });
        continue;
      }
      issues.push({
        check: "planner_note_changed_by_hook",
        item: `anchor: ${file}`,
        file,
        pattern,
        message: `A planner-note anchor for ${file} is not in that file byte for byte. A hook may have changed the planner note, or the file changed. Build will not plan from a changed anchor.`,
        suggestion: plannerNoteIgnoreOffer,
        ignoreLine: PLANNER_NOTE_PRETTIER_IGNORE_LINE,
      });
    }
  }

  const allowedPhases = PLANNABLE_PHASES;
  if (!allowedPhases.includes(currentPhase)) {
    issues.push({
      check: "phase_status",
      currentPhase,
      allowedPhases,
      message: `Story phase is "${currentPhase}", must be one of: ${allowedPhases.join(", ")}`,
      suggestion: "Update phase to 'ready' when story is complete"
    });
  }

  // 3. Check frontmatter has targetFiles
  const normalizedTargets = normalizeTargetFiles(frontmatter.targetFiles);
  const fmTargets = normalizedTargets.map(t => t.path);
  // backlog.feat.system-file-signed-apply-rail: rks_exec refuses every plan step that writes a user-only
  // system file, so a story that lists one cannot be built on-rail. Blocking here unless the clearance
  // names a child project (where the guard checks govern root CLAUDE.md); a missing clearance is judged
  // as a routekit copy.
  if (railClearance?.projectKind !== "child") {
    for (const target of fmTargets) {
      if (typeof target !== "string" || !isUserOnlySystemFile(target)) continue;
      issues.push({
        check: "user_only_system_file_target",
        file: target,
        message: `${target} is a user-only system file. rks_exec refuses any plan step that writes it, so this story cannot be built on-rail.`,
        suggestion: `Have a Governor record the exact content with rks_system_file_propose and the user run routekit system-file apply ${problemId}, or build the story off-rail (guardrails-off).`,
      });
    }
  }
  const fmCreateFiles = new Set(
    normalizedTargets
      .filter(t => t.op === 'create' || t.action === 'CREATE' || t.create === true)
      .map(t => t.path)
  );
  // backlog.fix.target-extraction-prose-bullets-read-as-paths (choice 1D): one selector —
  // frontmatter targetFiles are the only source when non-empty, else path-leading body
  // bullets. Body path bullets the frontmatter omits are surfaced as a non-blocking warning.
  const selectedTargets = selectStoryTargets({ frontmatter, body });
  const allTargets = Array.from(selectedTargets);
  const bodyTargetsNotInFrontmatter = selectedTargets.omittedBodyTargets;
  if (bodyTargetsNotInFrontmatter.length > 0) {
    warnings.push({
      check: "body_target_not_in_frontmatter",
      severity: "warning",
      files: bodyTargetsNotInFrontmatter,
      message: `Body ## Target Files bullet(s) name path(s) absent from frontmatter targetFiles: ${bodyTargetsNotInFrontmatter.join(", ")}. Frontmatter targetFiles is authoritative, so these are not targets.`,
      suggestion: "Add the path(s) to frontmatter targetFiles if they are meant to be changed, or remove the bullet(s) from ## Target Files."
    });
  }

  // Re-validate the FRONTMATTER entries against disk on every readiness check.
  //
  // resolveTargets was imported and never called — the resolution machinery, including its
  // 'EDIT but file does not exist' and 'CREATE but file exists' mismatch strings, was dead.
  // It must run over frontmatter.targetFiles and NOT over `allTargets`: `fmTargets` above
  // discards the op one line after normalizing, so by the time the existence loop runs only
  // strings remain, which is exactly why a stale op:edit path was being diagnosed as a
  // missing create directive.
  //
  // Nothing here re-validates when the tree moves under an approved story, so a story can
  // sit at arch-approved naming paths that no longer exist. This check runs immediately
  // before the planner spawns, so its answer cannot expire.
  const resolvedTargets = resolveTargets(projectRoot, frontmatter.targetFiles);
  const staleEditTargets = new Set(
    resolvedTargets.filter(t => t.mismatch === 'EDIT but file does not exist').map(t => t.path)
  );

  if (allTargets.length === 0) {
    issues.push({ 
      check: "target_files", 
      message: "No targetFiles in frontmatter or ## Target Files section",
      suggestion: "Add targetFiles to frontmatter or ## Target Files section with paths to edit"
    });
  }

  // backlog.fix.build-route-conflict-found-before-exec: report, before planning, which build route
  // refuses this story. Both verdicts come from the predicates the enforcing paths call:
  // isGovernancePath with exec's protectedPatterns (on-rail rks_exec, server/exec.mjs) and
  // evaluateOffRailPathAdmission (rks_guardrails_off). A single-route refusal is a warning; a story
  // both routes refuse is a blocking issue, raised before refine and plan spend a run.
  // fmTargets is normalizeTargetFiles(frontmatter.targetFiles).map(path), the same list
  // guardrailsOff's loadStoryTargetFiles builds.
  if (fmTargets.length > 0) {
    // Same assembly as exec.mjs: protected first, then projectProtected.
    const routeProtectedConfig = loadProjectProtectedConfig(projectRoot);
    const routeProtectedPatterns = [
      ...(routeProtectedConfig.protected || []),
      ...(routeProtectedConfig.projectProtected || []),
    ];
    const onRailRefused = fmTargets.filter((t) => isGovernancePath(projectRoot, t, routeProtectedPatterns));
    const offRail = evaluateOffRailPathAdmission(projectRoot, fmTargets);
    const offRailTargetsText = offRail.refusedTargets && offRail.refusedTargets.length > 0
      ? ` (${offRail.refusedTargets.join(", ")})`
      : "";
    if (onRailRefused.length > 0) {
      // The off-rail advice is given only when off-rail admits the story; otherwise the message
      // names the off-rail refusal and points at the blocking build_route_none_admits issue.
      const onRailAdvice = offRail.admitted
        ? "Build it off-rail (guardrails-off)."
        : `rks_guardrails_off also refuses this story (reason ${offRail.reason}); see build_route_none_admits.`;
      warnings.push({
        check: "build_route_onrail_refused",
        severity: "warning",
        targets: onRailRefused,
        message: `On-rail rks_exec will refuse this story: governance path(s) ${onRailRefused.join(", ")} (isGovernancePath). ${onRailAdvice}`,
      });
    }
    // off_rail_disabled is the project's chosen posture, not a fault of this story: when on-rail
    // admits the story there is nothing to warn about. non_core_work and invalid_offrail_config
    // still warn, and a story both routes refuse still raises build_route_none_admits below.
    const offRailRefusalIsPosture = offRail.reason === "off_rail_disabled" && onRailRefused.length === 0;
    if (!offRail.admitted && !offRailRefusalIsPosture) {
      warnings.push({
        check: "build_route_offrail_refused",
        severity: "warning",
        reason: offRail.reason,
        targets: offRail.refusedTargets,
        message: `rks_guardrails_off will refuse this story with reason ${offRail.reason}${offRailTargetsText}: ${offRail.message}`,
      });
    }
    if (onRailRefused.length > 0 && !offRail.admitted) {
      issues.push({
        check: "build_route_none_admits",
        onRailTargets: onRailRefused,
        offRailReason: offRail.reason,
        offRailTargets: offRail.refusedTargets,
        message: `No build route admits this story: on-rail rks_exec refuses governance path(s) ${onRailRefused.join(", ")}, and rks_guardrails_off refuses with reason ${offRail.reason}${offRailTargetsText}.`,
        suggestion: "Re-scope targetFiles, or widen offRail.roots in .rks/project.json, before refine and plan run.",
      });
    }
  }

  // 3. Verify each target file exists - missing files MUST have CREATE FILE directive
  const createFileDirectives = extractCreateFileDirectives(body);
  // A directive alone is NOT enough. The planner binds a create_file step from the FENCED
  // BLOCK that follows the directive; with no block it falls through to the LLM, and when
  // that produces nothing usable the failure is `failureClass: "structural"` with
  // `refinable: false` — an unrecoverable dead end discovered only after a full LLM pass.
  // Catching it here costs nothing and is why this is an issue, not a warning: readiness
  // short-circuits BEFORE any planner spawn.
  //
  // Bind through the planner's OWN extractors, never a proximity regex — a separate matcher
  // can disagree with what the planner actually binds, which is worse than no check at all.
  // Hoisted above the loop: both scan the whole body once.
  const createFileBlocks = buildCreateFileBlocks(body, fmCreateFiles);
  // backlog.fix.gate-excerpts-withhold-protected-paths: every declared target the content egress policy
  // refuses is recorded here, whether or not it exists on disk and whatever its op, so it is raised as
  // the blocking search_target_withheld below. A protected op:create target or a missing protected
  // op:edit target blocks the same way an existing one does. isWithheld reads no file.
  for (const target of allTargets) isWithheld(target);
  for (const target of allTargets) {
    const targetPath = path.resolve(projectRoot, target);
    if (!fs.existsSync(targetPath)) {
      // Check if there's a CREATE FILE directive in body OR op: create in frontmatter
      // Both sources are evaluated INDEPENDENTLY, never short-circuited into one flag.
      // `||` would make the suggestion below unable to name which source actually
      // satisfied the check, which is the intent-sourced-status defect this story removes:
      // a story whose op:create came from frontmatter alone was told "CREATE FILE directive
      // found", and an operator spent three diagnostic rounds chasing a body directive that
      // was never there.
      const fromFrontmatter = fmCreateFiles.has(target);
      const fromBodyDirective = createFileDirectives.some((d) => createTargetPathsMatch(d, target));
      const hasDirective = fromFrontmatter || fromBodyDirective;
      if (hasDirective) {
        // Valid: file will be created
        warnings.push({
          check: "file_will_be_created",
          file: target,
          message: `Target file will be created: ${target}`,
          suggestion: fromBodyDirective
            ? (fromFrontmatter
                ? "CREATE FILE directive found in the body, and op: create declared in frontmatter"
                : "CREATE FILE directive found in the body")
            : "op: create declared in frontmatter; no CREATE FILE directive found in the body",
        });

        // The block check is the SHARED predicate (createTargetNoAuthorableBlockIssue below),
        // the same function rks_arch_verdict's gate runs, so ARCH and plan_ready cannot
        // disagree about whether a create target is buildable.
        const noBlockIssue = createTargetNoAuthorableBlockIssue(createFileBlocks, target, { body, declaredCreatePaths: fmCreateFiles });
        if (noBlockIssue) issues.push(noBlockIssue);
        const testBlockIssue = createTestBlockStaticAnalysisIssue(createFileBlocks, target);
        if (testBlockIssue) issues.push(testBlockIssue);
      } else if (staleEditTargets.has(target)) {
        // A frontmatter op:edit target whose path does not resolve. Previously this fell
        // into missing_create_directive below, whose suggestion is actively harmful here:
        // it tells the author to add a CREATE FILE directive, which would turn a typo'd or
        // moved path into a NEWLY CREATED empty file rather than surfacing the stale
        // reference. Same array, same severity — corrected identity and suggestion.
        issues.push({
          check: "stale_target_path",
          file: target,
          message: `targetFiles declares op:edit for a path that does not exist: ${target}`,
          suggestion: `Correct the path in targetFiles, or change its op to "create" if the file is genuinely new. Do NOT add a "// CREATE FILE:" directive to satisfy this — that would create an empty file instead of fixing the reference.`
        });
      } else {
        // Body-derived prose paths keep the original diagnosis: they carry no op, so a
        // create directive genuinely is the thing they are missing.
        issues.push({
          check: "missing_create_directive",
          file: target,
          message: `Target file does not exist and has no CREATE FILE directive: ${target}`,
          suggestion: `Add "// CREATE FILE: ${target}" to story body`
        });
      }
    }
  }

  // A create target whose file ALREADY exists. resolveTargets computes this mismatch, but
  // the existence loop above only enters its branch when the file is ABSENT, so a create/
  // exists collision fell through silently. A warning, not an issue: no story that passes
  // the gate today becomes newly blocked.
  for (const t of resolvedTargets) {
    if (t.mismatch === 'CREATE but file exists') {
      warnings.push({
        check: "create_target_exists",
        file: t.path,
        message: `targetFiles declares op:create for a path that already exists: ${t.path}`,
        suggestion: `Change its op to "edit", or remove the file first if it is meant to be regenerated.`
      });
    }
  }

  // A desc citing a line number is unverifiable and rots silently. Deliberately NOT range
  // checked: every recorded instance of this drift cited an offset that was still IN RANGE
  // for its file, so a range check returns clean on exactly the cases that matter. This
  // never claims an offset is wrong — only that a line number cannot be verified, and that
  // a verbatim anchor string can. Shape-based, so a version number or port in a desc is a
  // known false positive; that is why it is a warning and not a gate.
  for (const t of resolvedTargets) {
    // `:1118` or `:264-290` — the form this repo actually uses to cite a line. Requires the
    // colon, so a bare "8192" cap or a "0.51.0" version in prose does not trip it.
    if (typeof t.desc === "string" && /:\d{2,}(-\d+)?\b/.test(t.desc)) {
      warnings.push({
        check: "desc_cites_line_offset",
        file: t.path,
        message: `targetFiles desc for ${t.path} cites a line number, which cannot be verified and goes stale when the file moves`,
        suggestion: `Cite a verbatim anchor string from the file instead of a line offset. Content-keyed references survive edits above them; line numbers do not.`
      });
    }
  }

  // 4. Extract and validate SEARCH patterns
  // Each pattern must exist in AT LEAST ONE target file (not all)
  const searchPatterns = extractSearchPatterns(body);
  // Canonical blocks as PAIRS. STORY-scoped, exactly like searchPatterns above, so it
  // MUST be attributed to a target before any per-target predicate is applied — see 4b.
  const replacePairs = extractSearchReplacePairs(body);

  // REPORTED COUNT EQUALS COUNT ACTUALLY SUBMITTED. `searchPatterns.length` is the EXTRACTION
  // array length; patterns skipped below (empty CREATE-FILE blocks, or every target absent) are
  // never submitted to the matcher. Reporting the extraction length as "patterns validated" is a
  // number naming something it did not observe.
  let submittedPatterns = 0;

  // ATTRIBUTED UNIQUENESS (backlog.fix.plan-ready-pattern-unique-indentation-and-locations).
  // pattern_unique is counted in the file a block is ATTRIBUTED to, never in the first declared
  // target that happens to contain the text. A non-identity block is attributed by
  // extractExplicitEdits (what the planner binds and exec edits). An identity anchor (SEARCH ===
  // REPLACE, which extractExplicitEdits drops) is attributed by the label rks_plan_review binds
  // (extractAuthoredBlocks), and only on an exact declared-target path.
  const explicitEdits = extractExplicitEdits(body, projectRoot, allTargets);
  const attributedBlocks = [];
  const attributedKeys = new Set();
  const addAttributed = (file, search) => {
    const key = `${file}\u0000${eolKey(search)}`;
    if (attributedKeys.has(key)) return;
    attributedKeys.add(key);
    attributedBlocks.push({ file, search });
  };
  for (const edit of explicitEdits) {
    if (edit?.search && edit?.file) addAttributed(edit.file, edit.search);
  }
  for (const block of extractAuthoredBlocks(body)) {
    if (block.kind !== "at_marker" || !block.label || !allTargets.includes(block.label)) continue;
    const search = block.search.trimEnd();
    if (!search.trim() || search !== block.replace.trimEnd()) continue; // identity anchors only
    addAttributed(block.label, search);
  }
  const attributedPatterns = new Set(attributedBlocks.map((b) => eolKey(b.search)));
  for (const { file, search } of attributedBlocks) {
    if (isWithheld(file)) continue; // never opened; raised as search_target_withheld
    const attributedTarget = path.resolve(projectRoot, file);
    if (!fs.existsSync(attributedTarget)) continue; // create target — warned elsewhere, never failed
    let attributedText;
    try {
      attributedText = fs.readFileSync(attributedTarget, "utf8");
    } catch {
      continue;
    }
    const occurrences = findPatternOccurrences(attributedText, search);
    if (occurrences.count > 1) {
      issues.push({
        check: "pattern_unique",
        file,
        pattern: search.slice(0, 100) + (search.length > 100 ? "..." : ""),
        matchLines: occurrences.lines,
        message: `SEARCH pattern matches ${occurrences.count} times in ${file} (lines ${occurrences.lines.join(", ")})`,
        suggestion: "Add more context to make pattern unique",
        ambiguityPolicy: AMBIGUITY_POLICY
      });
    }
  }

  for (const pattern of searchPatterns) {
    if (!pattern) continue; // Skip empty patterns (CREATE FILE blocks)

    let foundInAnyTarget = false;
    let lastSuggestion = null;
    let lastContentWithheld = false;
    let checkedAnyTarget = false;

    for (const target of allTargets) {
      const targetPath = path.resolve(projectRoot, target);
      // Asked before existsSync, so a protected target is not even stat'ed here.
      if (isWithheld(target)) {
        lastContentWithheld = true; // never opened; raised as search_target_withheld
        continue;
      }
      if (!fs.existsSync(targetPath)) continue;

      checkedAnyTarget = true;
      const result = patternExistsInFile(projectRoot, target, pattern);

      if (result.found) {
        foundInAnyTarget = true;
        // A pattern that an attributed block carries is counted in THAT block's file (above).
        // This first-target count is kept only for a pattern no block attributes.
        if (!attributedPatterns.has(eolKey(pattern))) {
          const fileContent = fs.readFileSync(targetPath, "utf8");
          const occurrences = findPatternOccurrences(fileContent, pattern);
          if (occurrences.count > 1) {
            // RECONCILED with packages/mcp-rks/src/llm/reviewer.mjs: a non-unique pattern
            // is FATAL in both validators. It used to warn here and fail there, so a story
            // could pass this readiness gate and then be rejected by the planner for the
            // very pattern this gate had just approved.
            issues.push({
              check: "pattern_unique",
              file: target,
              pattern: pattern.slice(0, 100) + (pattern.length > 100 ? "..." : ""),
              matchLines: occurrences.lines,
              message: `SEARCH pattern matches ${occurrences.count} times in ${target} (lines ${occurrences.lines.join(", ")})`,
              suggestion: "Add more context to make pattern unique",
              ambiguityPolicy: AMBIGUITY_POLICY
            });
          }
        }
        break; // Found in one target, no need to check others
      } else {
        lastSuggestion = result.suggestion;
      }
    }

    if (checkedAnyTarget) submittedPatterns++;

    if (!foundInAnyTarget) {
      issues.push({
        check: "pattern_exists",
        pattern: pattern.slice(0, 100) + (pattern.length > 100 ? "..." : ""),
        // backlog.fix.gate-excerpts-withhold-protected-paths: a protected target was not opened, so
        // "not found" would report something nobody observed.
        ...(lastContentWithheld ? { contentWithheld: true } : {}),
        message: lastContentWithheld
          ? `SEARCH pattern not verified: it is in no target file plan_ready opened, and a protected target was not opened`
          : `SEARCH pattern not found in any target file`,
        suggestion: lastSuggestion
          ? `Similar content found:\n${lastSuggestion}`
          : (lastContentWithheld
            ? "SEARCH text not verified: a protected target is never opened, so whether the text is in it is not reported."
            : "Pattern may be outdated")
      });
    }
  }

  // 4a-bis. FILE-ATTRIBUTED PRESENCE — the reconciliation.
  //
  // The loop above is STORY-scoped: it asks "is this pattern present in ANY declared target?"
  // The planner reviewer is FILE-scoped: validateExplicitEdits reads path.join(projectRoot,
  // targetFile) and asks "is it present in THE file this edit names?". A pattern declared
  // against file A but present only in file B therefore passed this gate and was then rejected
  // by the reviewer as pattern_not_found — ready:true followed by "N of M explicit edits failed
  // validation", with byte-identical extraction and identical exact-bytes matching on both
  // sides. That is the defect, and it is why a story could clear readiness and never plan.
  //
  // Attribution comes from extractExplicitEdits — the reviewer's OWN extractor — so the two
  // gates cannot disagree about which file an edit names. Presence comes from
  // patternPresenceInContent, the one shared matcher both now use.
  //
  // PROHIBITED: do NOT raise an issue for a target that does not exist on disk. `op: create`
  // targets are deliberately WARNED (file_will_be_created), never failed; failing them here
  // would red the readiness gate for every story that creates a file.
  //
  // Hoisted: 4b below asks the SAME extractor whether a target has a bindable edit, so both
  // checks read one extraction and cannot disagree about which file an edit names.
  // explicitEdits is extracted once, above the story-scoped loop, because attributed
  // uniqueness reads the same extraction.
  for (const [blockIndex, edit] of explicitEdits.entries()) {
    // A block that bound to NO file was previously skipped here in silence — `path.resolve`
    // cannot run on a null, so readiness returned true and the planner then rejected the same
    // block. That is the ready:true-then-refuse sequence this section exists to close, and it
    // was still open for the attribution case.
    //
    // Refuse it here instead, before a worker spawns. Deliberately NOT create-scoped: the
    // measured field failure was an op:edit target whose SEARCH text was a substring of four
    // declared targets, which a create-only rule leaves broken. The rule is that a block must
    // bind to EXACTLY ONE declared target.
    if (edit?.search && !edit?.file) {
      const fragment = String(edit.search).split("\n").find((l) => l.trim()) || "";
      issues.push({
        check: "search_block_unattributed",
        blockIndex,
        searchFragment: fragment.trim().slice(0, 80),
        message: `SEARCH block #${blockIndex} could not be attributed to any declared target`,
        suggestion: `Add a "### <path>" heading immediately above the block, naming a path exactly as it appears in targetFiles. Write the path alone — a "Target: " label is accepted, but prose in the heading is not.`
      });
      continue;
    }
    if (!edit?.search || !edit?.file) continue;
    if (isWithheld(edit.file)) continue; // never opened; raised as search_target_withheld
    const attributedPath = path.resolve(projectRoot, edit.file);
    if (!fs.existsSync(attributedPath)) continue; // create target — warned elsewhere, never failed
    let attributedContent;
    try {
      attributedContent = fs.readFileSync(attributedPath, "utf8");
    } catch {
      continue; // unreadable is not "absent"; the reviewer reports file_not_found for this
    }
    const presence = patternPresenceInContent(attributedContent, edit.search);
    if (presence.found) continue;
    issues.push({
      check: "pattern_exists_in_named_file",
      file: edit.file,
      pattern: edit.search.slice(0, 100) + (edit.search.length > 100 ? "..." : ""),
      tiers: presence.tiers,
      whitespaceMismatch: presence.whitespaceMismatch === true,
      message: `SEARCH pattern not found in ${edit.file}, the file this edit names`,
      suggestion: presence.whitespaceMismatch
        ? "Pattern matches only after normalizing whitespace; copy the anchor verbatim including indentation."
        : "The pattern may exist in a different declared target. Attribute the edit to the file that actually contains it."
    });
  }

  // 4a-ter. Authored edit blocks that overlap on one file — the same predicate rks_plan_review
  // runs as overlapping_edit_regions, applied to the story (blocking).
  for (const issue of findAuthoredEditOverlapIssues({ frontmatter, body, projectRoot })) {
    issues.push(issue);
  }

  // 4b. Check existing MODIFY targets have modification specs (SEARCH/REPLACE or code blocks)
  for (const target of allTargets) {
    const targetPath = path.resolve(projectRoot, target);
    // backlog.fix.gate-excerpts-withhold-protected-paths: asked before existsSync, so a protected target is
    // not stat'ed here. Never opened; raised as search_target_withheld below.
    if (isWithheld(target)) continue;
    // Only check files that exist on disk and are NOT marked as create
    if (!fs.existsSync(targetPath)) continue;
    if (fmCreateFiles.has(target)) continue;

    // Check if body has SEARCH patterns that match this file
    const hasSearchPattern = searchPatterns.length > 0 && searchPatterns.some(pattern => {
      const result = patternExistsInFile(projectRoot, target, pattern);
      return result.found;
    });

    // backlog.fix.refine-apply-no-growth-fixed-point: on a note over the size cap, refine
    // delivers code context OUT OF BAND rather than injecting a `### Target:` section the cap
    // prune would strip. The one-line marker is the durable record that context was supplied.
    // Without this clause the suppression below is permanently false on exactly those notes,
    // and no_search_pattern_for_modify is raised forever.
    //
    // backlog.fix.plan-ready-heading-only-edit-target-false-ready: a heading that merely NAMES
    // the target no longer suppresses this check. It used to — any `### <path>` or
    // `### Target: <path>` line resolving to the target was sufficient on its own, even with
    // nothing beneath it, so plan_ready reported ready for a target the planner then could
    // not bind a step to (coverage_gap). The suppression now requires a BINDABLE edit: the
    // planner's own extractor (extractExplicitEdits, hoisted above 4a-bis) must yield at
    // least one edit attributed to this target. No separate heading or block regex decides
    // it, so plan_ready and the planner cannot disagree about what binds.
    //
    // hasSearchPattern above stays an INDEPENDENT clearing term in the raise condition and
    // must not be folded into or gated by this one: refine's add_search_pattern apply
    // injects IDENTITY blocks, which extractExplicitEdits drops, so recovery converges only
    // through hasSearchPattern seeing the anchor in the target's content.
    //
    // The out-of-band marker path is unchanged (see the size-cap note above).
    const hasBindableEdit = explicitEdits.some((e) => e?.file === target);
    const hasInjectedSnippet =
      hasBindableEdit ||
      body.includes(`<!-- rks:context-out-of-band: ${target} -->`) ||
      plannerContextFiles.has(target) ||
      plannerAnchorFilesFound.has(target);

    // backlog.fix.identity-hunk-passes-as-change-spec: an identity hunk satisfies
    // no_search_pattern_for_modify below (it IS a valid anchor) while specifying
    // no change. WARN, never block — refine's add_search_pattern injects identity
    // anchors deliberately (server/refine.mjs, add_search_pattern apply branch), and
    // blocking would wedge the very recovery loop that injection exists to drive.
    // An author-written anchored location that no authored block whose REPLACE differs
    // overlaps is refused below, before planning, as anchored_location_unedited: the rule
    // rks_plan_review applies, through findAnchoredLocationUneditedIssues (plan-quality.mjs;
    // backlog.fix.identity-anchor-gate-verdicts-disagree), which exempts refine-marked anchors.
    //
    // replacePairs is STORY-scoped, so attribute to THIS target FIRST — the same
    // content-matching compensation hasSearchPattern applies above. Testing the raw
    // story-wide list with .every() would ask "is every block in the STORY identity",
    // which never fires on a story mixing an anchor-only target with a real edit.
    const pairsForTarget = replacePairs.filter(
      (p) => patternExistsInFile(projectRoot, target, p.search).found
    );
    if (
      pairsForTarget.length > 0 &&
      pairsForTarget.every((p) => isIdentityHunk(p.search, p.replace))
    ) {
      warnings.push({
        check: "anchor_only_target",
        file: target,
        message: `Existing target file "${target}" has only identity SEARCH/REPLACE blocks — every block anchors a location but specifies no change`,
        suggestion: `Give at least one block for ${target} a REPLACE side that differs from its SEARCH side, carrying the change itself. A desc does not stand in for the change.`
      });
    }

    if (!hasSearchPattern && !hasInjectedSnippet) {
      issues.push({
        check: "no_search_pattern_for_modify",
        file: target,
        message: `Existing target file "${target}" has no SEARCH pattern — modify targets require at least one SEARCH block with exact code to find`,
        suggestion: `Add SEARCH/REPLACE blocks showing the exact code to find and replace in ${target}`
      });
    }
  }

  // backlog.fix.anchor-only-edit-story-reaches-build: an existing edit target with no block whose
  // REPLACE differs from its SEARCH has no approved change. BLOCKING, unlike anchor_only_target
  // above. It cannot wedge refine: a story that passed rks_arch_verdict's gate carries a real block
  // for every existing edit target, and an anchor refine adds beside that block removes nothing.
  // A story without one is the defect itself and goes back to PO; refine cannot author the change.
  issues.push(...findAnchorOnlyEditTargetIssues({ frontmatter, body, projectRoot }));

  // backlog.fix.create-block-cut-short-refused-before-build: a create block the extractors would
  // cut short at an inner three-backtick sequence, or a malformed or second fence after it, up to the
  // next create directive for another frontmatter op:create target. BLOCKING.
  issues.push(...findCreateBlockFenceCutShortIssues({ frontmatter, body, projectRoot }));

  // backlog.fix.server-import-parity-refused-before-build: a handler static import binding the story
  // leaves unmirrored in server.mjs fails the handler-family import tests. BLOCKING.
  issues.push(...findServerImportParityIssues({ frontmatter, body, projectRoot }));

  // backlog.fix.required-test-not-authored-before-build: a test requirementCoverage names that is
  // neither in its testFile on disk nor authored in the story is BLOCKING, so the story is refused
  // before a plan is spent instead of being written unreviewed by the builder.
  issues.push(...findRequiredTestNotAuthoredIssues({ frontmatter, body, projectRoot }));

  // backlog.fix.gate-excerpts-withhold-protected-paths: one blocking issue per file plan_ready did not
  // open. Path and policy reason only; identical whether or not any SEARCH text is in the file.
  for (const [file, reason] of withheldFiles) {
    issues.push({
      check: "search_target_withheld",
      file,
      reason,
      message: `${file} is a protected path (${reason}); plan_ready does not open it, so no SEARCH or planner-note anchor for it can be verified`,
      suggestion: "A protected file cannot be planned or built on-rail. Remove it from targetFiles, or have the user apply the edit by hand outside the rail.",
    });
  }

  // 5. Check acceptance criteria quality
  const hasCheckboxes = /- \[ \]/.test(body);
  if (!hasCheckboxes) {
    warnings.push({
      check: "acceptance_criteria",
      message: "No checkbox items found in acceptance criteria",
      suggestion: "Add specific testable criteria with - [ ] format"
    });
  }

  // backlog.fix.identity-anchor-gate-verdicts-disagree: an author-written identity block labelled
  // with an op:edit target that no authored block for the same file whose REPLACE differs overlaps
  // is BLOCKING here, under the check name rks_plan_review uses, so the story is refused before a
  // plan is spent. anchor_only_target above stays a warning.
  issues.push(...findAnchoredLocationUneditedIssues({ frontmatter, body }));
  // backlog.feat.plan-ready-runs-authoring-guards: the project's authoring guards, after every check above —
  // the same predicate readPlanReadyGate composes for rks_arch_verdict and rks_test_block_check.
  issues.push(...findAuthoringGuardIssues({ frontmatter, body, projectRoot }));
  // backlog.fix.unobservable-test-file-refused-before-build: a testFiles entry the ship's full-suite gate cannot
  // observe would halt the ship after the work is done. BLOCKING, after every check above: the same predicate
  // readPlanReadyGate composes for rks_arch_verdict and rks_test_block_check, and rks_guardrails_off refuses on.
  issues.push(...findTestFileUnobservableIssues({ frontmatter, projectRoot }));
  // backlog.fix.review-security-pattern-refused-before-build: an authored line the review's block-tier security
  // scan matches would stop the review preview and the ship. BLOCKING, after every check above; the same predicate
  // readPlanReadyGate composes.
  issues.push(...findReviewSecurityPatternIssues({ frontmatter, body, projectRoot }));

  // 6. Validate CREATE FILE directive syntax
  // Both grammars, per backlog.fix.create-file-directive-grammar-not-reconciled. The
  // .replace() must be broadened with the .match() or a heading-form line survives the
  // strip, firstWord becomes the literal "###", and the remediation is nonsense.
  const createFileMatches =
    body.match(/(?:\/\/\s*CREATE\s+FILE:\s*(.+))|(?:^[^\S\n]*#{2,3}\s*CREATE\s+FILE:\s*(.+))/gim) || [];
  for (const match of createFileMatches) {
    const pathPart = match.replace(/^[^\S\n]*(?:\/\/|#{2,3})\s*CREATE\s+FILE:\s*/i, "").trim();
    if (pathPart.includes(" ") && !pathPart.startsWith("//")) {
      // Path contains spaces - likely has description mixed in
      const firstWord = pathPart.split(/\s+/)[0];
      warnings.push({
        check: "create_file_syntax",
        message: `CREATE FILE path may contain description: "${pathPart.slice(0, 50)}..."`,
        suggestion: `Use "// CREATE FILE: ${firstWord}" (path only, no description after)`
      });
    }
  }

  // 7. BLOCKING: Check for Telemetry section (unless opted out)
  const hasTelemetrySection = /^#+ Telemetry/m.test(body);
  const skipTelemetry = frontmatter.skipTelemetry === true || frontmatter.skipTelemetry === "true";
  if (!hasTelemetrySection && !skipTelemetry) {
    warnings.push({
      check: "missing_telemetry",
      message: "No ## Telemetry section found",
      suggestion: "Add a ## Telemetry section with events to emit, or add skipTelemetry: true to frontmatter if not applicable"
    });
  }

  // 8. BLOCKING: Check for Testing Requirements section
  // Accepts: ## Testing Requirements, ## Test Cases, testFile frontmatter, or testExempt: true
  const hasTestingSection = /^#+ (Testing Requirements|Test Cases)/m.test(body);
  const hasTestRequirements = frontmatter.testRequirements && frontmatter.testRequirements.length > 0;
  const hasTestFile = frontmatter.testFile && String(frontmatter.testFile).trim().length > 0;
  const isTestExempt = frontmatter.testExempt === true || frontmatter.testExempt === "true";

  const hasTestStory = frontmatter.testStory && String(frontmatter.testStory).trim().length > 0;

  if (!hasTestingSection && !hasTestRequirements && !hasTestFile && !isTestExempt && !hasTestStory) {
    issues.push({
      check: "missing_testing_requirements",
      message: "Missing ## Testing Requirements section - all stories must specify what tests are needed",
      suggestion: "Add a ## Testing Requirements section, a testFile frontmatter field, testExempt: true for doc-only stories, or testStory: '<storyId>' for paired story linkage"
    });
  }

  // 8b. QUALITY: Check testing requirements depth and error-path coverage
  if (hasTestingSection && !isTestExempt) {
    // Extract the Testing Requirements section content (heading to next heading or end)
    const headingMatch = body.match(/^#+ (?:Testing Requirements|Test Cases)\s*$/m);
    if (headingMatch) {
      const startIdx = headingMatch.index + headingMatch[0].length;
      const rest = body.slice(startIdx);
      const nextHeading = rest.search(/\n#+ /);
      const testSection = nextHeading !== -1 ? rest.slice(0, nextHeading) : rest;
      const checkboxItems = (testSection.match(/- \[ \]/g) || []).length;
      if (checkboxItems < 2) {
        warnings.push({
          check: "shallow_testing_requirements",
          checkboxCount: checkboxItems,
          message: `Testing Requirements has only ${checkboxItems} checkbox item(s) — minimum 2 recommended (happy path + error path)`,
          suggestion: "Add at least one error-path test scenario (e.g., 'Test that X fails gracefully when Y is missing')"
        });
      }

      // Check for error-path keywords in testing requirements
      const errorPathKeywords = /\b(error|fail|invalid|missing|reject|throw|edge case|boundary|undefined|null|empty|corrupt|malform|timeout|broken)\b/i;
      if (!errorPathKeywords.test(testSection)) {
        warnings.push({
          check: "no_error_path_tests",
          message: "Testing Requirements has no error-path or edge-case scenarios",
          suggestion: "Add at least one test for failure handling (e.g., 'Test that function throws when input is invalid')"
        });
      }
    }
  }

  // 7. Check for test files in targetFiles
  // Test files match patterns: .test., .spec., __tests__/, tests/
  const testFilePatterns = ['.test.', '.spec.', '__tests__/', 'tests/', '.test.ts', '.test.tsx', '.test.js', '.spec.ts', '.spec.tsx', '.spec.js'];
  const hasTestFileInTargets = allTargets.some(target => {
    const normalizedTarget = typeof target === 'string' ? target : (target.path || '');
    return testFilePatterns.some(pattern => normalizedTarget.includes(pattern));
  });

  // Also check Testing Requirements section for test file references
  const testFileInBody = testFilePatterns.some(pattern => body.includes(pattern));

  if (!hasTestFileInTargets && !testFileInBody && !hasTestStory) {
    warnings.push({
      check: "no_test_files",
      message: "No test files specified in targetFiles or Testing Requirements section",
      suggestion: "Add a test file to targetFiles (e.g., src/Component.test.tsx with action: CREATE) or reference test files in Testing Requirements"
    });
  }

  // 10. Check for malformed SEARCH/REPLACE blocks (markers inside code fences)
  if (/```[\w]*\n\s*\/\/\s*SEARCH:/i.test(body)) {
    warnings.push({
      check: "search_replace_format",
      message: "SEARCH marker found INSIDE code block — planner expects markers OUTSIDE code fences",
      suggestion: "Correct format:\n\nSEARCH:\n```javascript\ncode to find\n```\n\nREPLACE:\n```javascript\nnew code\n```"
    });
  }

  // 11. Block multi-file stories (>2 targets) unless explicitly acknowledged
  if (allTargets.length >= 3) {
    const acknowledged = frontmatter.multiFileAcknowledged === true || frontmatter.multiFileAcknowledged === "true"
      || plannerItems.some((item) => item.kind === "multi-file-ack");
    if (acknowledged) {
      warnings.push({
        check: "multi_file_story",
        targetCount: allTargets.length,
        message: `Story has ${allTargets.length} target files (multiFileAcknowledged) - proceed with caution`,
        suggestion: "Multi-file stories have higher partial failure rates"
      });
    } else {
      issues.push({
        check: "multi_file_blocked",
        targetCount: allTargets.length,
        message: `Story has ${allTargets.length} target files - multi-file stories are blocked (>2 targets)`,
        suggestion: "Land this story as a multi-step plan or staged commits (plan tractability is resolved at the plan level, not by splitting the story), or call rks_refine_apply with type: acknowledge_multi_file to set multiFileAcknowledged: true programmatically"
      });
    }
  }

  const ready = issues.length === 0;
  // Report the comparison that was performed, not only its result. Without this a caller
  // cannot distinguish "every frontmatter target was resolved and all were fine" from
  // "no frontmatter targets were resolved at all" — both present as an absence of issues.
  const targetResolution = {
    checked: resolvedTargets.length,
    stale: resolvedTargets.filter(t => t.mismatch === 'EDIT but file does not exist').map(t => t.path),
    createCollisions: resolvedTargets.filter(t => t.mismatch === 'CREATE but file exists').map(t => t.path),
  };
  return {
    ready,
    currentPhase,
    issues,
    warnings,
    targetResolution,
    plannerNote: { path: plannerNote.relPath, exists: plannerNote.exists, stale: plannerNote.stale, items: plannerItems.length, anchorsChecked: plannerAnchorsChecked },
    summary: ready
      ? `Story ready for planning (${allTargets.length} targets, ${submittedPatterns + plannerAnchorsChecked} patterns validated)`
      : `Story needs refinement: ${issues.length} issues found`
  };
}
