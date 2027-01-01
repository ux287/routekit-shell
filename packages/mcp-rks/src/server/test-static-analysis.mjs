import fs from 'fs';
import path from 'path';

// ── Position-preserving mask ────────────────────────────────────────────────────
//
// backlog.fix.test-static-analysis-false-blocks (decision 2026-10-02). Every check
// in this module used to read the RAW source, so a brace inside "})" ended a test
// body early (no_assertions on a test with four expects), a `.toBe(10.22)` inside a
// comment was a critical finding, and the loop detector brace-matched through
// string contents. Every check now runs on ONE masked copy of the source: the
// interior of every string, template and regex literal and every line/block comment
// is replaced by spaces, newlines are kept, and the length is unchanged — so every
// offset and every line number computed on the mask is the same in the original.
// Reported text (test names, snippets) is read from the ORIGINAL at the same offsets.

// Which applied files exec Layer D analyses (backlog.fix.layer-d-input-filter-omits-tsx-jsx-cjs-mts):
// .test/.spec files with a mjs, cjs, js, ts, mts or cts extension. One shared, stateless pattern
// (no g/y flag) for both the pre-apply snapshot filter and the testFilesApplied filter in exec.mjs.
// .tsx and .jsx are deliberately WITHHELD: maskTestSource is not JSX-aware (an apostrophe or `//`
// in JSX text, or two closing tags on one line, can blank real code and raise a false
// no_assertions block). Admission waits on backlog.fix.layer-d-admit-tsx-jsx-after-jsx-aware-masking.
export const LAYER_D_TEST_FILE_PATTERN = /\.(test|spec)\.(mjs|cjs|js|ts|mts|cts)$/;

// A `/` starts a regex literal only after one of these tokens; after anything else
// (an identifier, a number, `)` or `]`) it is division. Conservative on purpose: a
// division mis-read as a regex would blank real code and could hide a violation
// (fail open), so only unambiguous regex positions are masked.
const REGEX_PRECEDING_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await',
]);

/**
 * Mask string/template/regex literal interiors and comments with spaces.
 * Returns a string of identical length with every newline at the same offset.
 * Literal delimiters (quotes, backticks, regex slashes) are kept so the
 * test-header pattern still recognises `it('…', () => {`; `${`/`}` of a template
 * expression are blanked and the expression itself is scanned as code.
 */
export function maskTestSource(content) {
  if (typeof content !== 'string') return content;
  const n = content.length;
  const out = content.split('');
  const blank = (k) => {
    if (k < n && out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  // One counter per open template `${` expression: the brace depth inside it.
  const templateStack = [];
  let lastSig = ''; // last significant code character ('' = start of input)
  let lastWord = ''; // the identifier/keyword that lastSig ended, if any

  // Mask template text starting at j (just after an opening backtick or the `}`
  // closing an expression). Returns the index to resume code scanning at.
  const maskTemplateText = (j) => {
    while (j < n) {
      const ch = content[j];
      if (ch === '\\') { blank(j); blank(j + 1); j += 2; continue; }
      if (ch === '`') return j + 1;
      if (ch === '$' && content[j + 1] === '{') {
        blank(j); blank(j + 1);
        templateStack.push(0);
        lastSig = '{'; lastWord = '';
        return j + 2;
      }
      blank(j);
      j++;
    }
    return n;
  };

  // Mask a quoted string starting at its opening quote i. Unterminated strings stop
  // at the newline (JS forbids a raw newline in a quoted string).
  const maskQuoted = (i, q) => {
    let j = i + 1;
    while (j < n) {
      const ch = content[j];
      if (ch === '\\') { blank(j); blank(j + 1); j += 2; continue; }
      if (ch === q) return j + 1;
      if (ch === '\n') return j;
      blank(j);
      j++;
    }
    return n;
  };

  // Index of the closing `/` of a regex literal opening at i, or -1 when the
  // line ends first (then it was not a regex literal).
  const findRegexEnd = (i) => {
    let j = i + 1;
    let inClass = false;
    while (j < n) {
      const ch = content[j];
      if (ch === '\n' || ch === '\r') return -1;
      if (ch === '\\') { j += 2; continue; }
      if (inClass) { if (ch === ']') inClass = false; }
      else if (ch === '[') inClass = true;
      else if (ch === '/') return j;
      j++;
    }
    return -1;
  };

  const regexAllowed = () =>
    lastSig === '' ||
    REGEX_PRECEDING_PUNCT.has(lastSig) ||
    (lastSig === 'a' && REGEX_PRECEDING_KEYWORDS.has(lastWord));

  let i = 0;
  while (i < n) {
    const c = content[i];
    const d = content[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && content[i] !== '\n') { blank(i); i++; }
      continue;
    }
    if (c === '/' && d === '*') {
      blank(i); blank(i + 1); i += 2;
      while (i < n && !(content[i] === '*' && content[i + 1] === '/')) { blank(i); i++; }
      if (i < n) { blank(i); blank(i + 1); i += 2; }
      continue;
    }
    if (c === "'" || c === '"') {
      i = maskQuoted(i, c);
      lastSig = c; lastWord = '';
      continue;
    }
    if (c === '`') {
      i = maskTemplateText(i + 1);
      if (content[i - 1] === '`') { lastSig = '`'; lastWord = ''; }
      continue;
    }
    if (c === '/' && regexAllowed()) {
      const end = findRegexEnd(i);
      if (end !== -1) {
        for (let k = i + 1; k < end; k++) blank(k);
        i = end + 1;
        // A regex literal is a value: a `/` right after it is division.
        lastSig = ')'; lastWord = '';
        continue;
      }
    }
    if (c === '{') {
      if (templateStack.length > 0) templateStack[templateStack.length - 1]++;
      lastSig = c; lastWord = '';
      i++;
      continue;
    }
    if (c === '}') {
      if (templateStack.length > 0) {
        const top = templateStack.length - 1;
        if (templateStack[top] === 0) {
          templateStack.pop();
          blank(i);
          i = maskTemplateText(i + 1);
          if (content[i - 1] === '`') { lastSig = '`'; lastWord = ''; }
          continue;
        }
        templateStack[top]--;
      }
      lastSig = c; lastWord = '';
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(content[j])) j++;
      // After `.` (including `?.`) a word is a property name, never a keyword:
      // `opts.in / 2` is division (backlog.fix.test-static-analysis-mask-division-as-regex).
      lastWord = lastSig === '.' ? '' : content.slice(i, j);
      lastSig = 'a';
      i = j;
      continue;
    }
    if ((c === '+' || c === '-') && d === c) {
      // `++`/`--` right after a value is postfix, and the result is a value: a `/`
      // after it is division. Otherwise it is prefix and a regex may follow.
      const afterValue =
        lastSig === '0' || lastSig === ')' || lastSig === ']' ||
        lastSig === '`' || lastSig === "'" || lastSig === '"' ||
        (lastSig === 'a' && !REGEX_PRECEDING_KEYWORDS.has(lastWord));
      lastSig = afterValue ? ')' : c; lastWord = '';
      i += 2;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(content[j])) j++;
      lastSig = '0'; lastWord = '';
      i = j;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    lastSig = c; lastWord = '';
    i++;
  }
  return out.join('');
}

/**
 * Index just past the ')' that closes a parenthesised group whose '(' sits at `start - 1`
 * (i.e. `start` is the first character inside the group). Returns text.length when the
 * group never closes. Pass MASKED text, so parentheses inside literals and comments are
 * already blanked.
 */
function skipBalancedParens(text, start) {
  let depth = 1;
  let i = start;
  for (; i < text.length && depth > 0; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
  }
  return i;
}

/**
 * Find the brace-delimited body ranges of iteration constructs (for/while/forEach) in a test body.
 * Returns an array of [start, end) index pairs. Braceless single-statement loops produce no range
 * (an assertion inside one is rare in generated tests and not worth the false-positive risk) —
 * this exemption is stated in the iteration_only_assertion message so it is discoverable.
 *
 * Pass MASKED text (maskTestSource): brace matching on raw text counts braces inside string,
 * template and regex literals and comments. analyzeTestContent always passes the masked body.
 */
export function findLoopBodyRanges(body) {
  const ranges = [];
  const loopRe = /\b(?:for|while)\s*\(|\.\s*forEach\s*\(/g;
  let m;
  while ((m = loopRe.exec(body)) !== null) {
    let i = m.index + m[0].length;
    if (m[0].charAt(0) === '.') {
      // .forEach( callback: scan forward to the callback body opener '{'. Stop at ';'.
      while (i < body.length && body[i] !== '{' && body[i] !== ';') i++;
    } else {
      // for/while: skip the balanced parenthesised header first — a C-style header
      // `for (let i = 0; i < n; i++)` contains ';' that is not a statement end
      // (backlog.fix.test-static-analysis-test-detection-blind-spots). Then the FIRST
      // non-whitespace character after the header decides: '{' is a braced body,
      // anything else is a braceless single statement (no range). No forward scan —
      // a braceless body without a trailing ';' must not reach a later '{'.
      i = skipBalancedParens(body, i);
      while (i < body.length && /\s/.test(body[i])) i++;
    }
    if (i >= body.length || body[i] !== '{') continue;
    // Brace-match from the opener to find the body end.
    let depth = 0;
    let j = i;
    for (; j < body.length; j++) {
      if (body[j] === '{') depth++;
      else if (body[j] === '}') { depth--; if (depth === 0) { j++; break; } }
    }
    ranges.push([i, j]);
  }
  return ranges;
}

/**
 * True when a test body has at least one assertion and EVERY assertion sits inside an iteration
 * body (no assertion executes outside it). An iteration-internal expect() passes the string-based
 * no_assertions check yet may never run — the collect-then-assert-once pattern (push failures in
 * the loop, expect(failures).toEqual([]) after it) is the correct shape and is NOT flagged.
 */
export function hasLoopOnlyAssertion(testBody) {
  const ranges = findLoopBodyRanges(testBody);
  if (ranges.length === 0) return false;
  const assertRe = /\bexpect\s*\(|\bassert[.(]/g;
  const positions = [];
  let a;
  while ((a = assertRe.exec(testBody)) !== null) positions.push(a.index);
  if (positions.length === 0) return false;
  const insideAnyLoop = (idx) => ranges.some(([s, e]) => idx >= s && idx < e);
  return positions.every(insideAnyLoop);
}

/** Normalise a changed-line entry (Set or array of 1-based line numbers) to a Set, else null. */
function toLineSet(value) {
  if (value == null) return null;
  if (Array.isArray(value)) return new Set(value);
  if (typeof value.has === 'function') return value;
  return null;
}

/** The changed-line set supplied for one file, or null (fail closed) when there is none. */
function changedLinesFor(changedLinesByFile, testFile) {
  if (!changedLinesByFile || typeof changedLinesByFile !== 'object') return null;
  if (changedLinesByFile instanceof Map) return toLineSet(changedLinesByFile.get(testFile));
  if (Object.prototype.hasOwnProperty.call(changedLinesByFile, testFile)) {
    return toLineSet(changedLinesByFile[testFile]);
  }
  return null;
}

/**
 * A finding blocks unless it is OBSERVED to sit outside this run's changes AND it does not
 * block regardless of change. `changedByThisRun === false` without
 * `blocksRegardlessOfChange: true` is the only non-blocking state; `null` (no changed-line set
 * supplied) blocks exactly as before — fail closed. Exported as the single blocking rule:
 * plan-ready's create_test_block_static_analysis filters its findings with this same function,
 * so the two cannot disagree (backlog.fix.test-static-analysis-unrecognised-test-forms-fail-closed).
 */
export function isBlocking(issue) {
  // An unrecognised_test_form issue blocks even on a line this run did not change: "unchanged"
  // would otherwise pass a test the analyzer never examined
  // (backlog.fix.test-static-analysis-unrecognised-test-forms-fail-closed, AC5).
  if (issue.blocksRegardlessOfChange === true) return true;
  return issue.changedByThisRun !== false;
}

/**
 * Analyze test files for quality issues using static analysis.
 * This is a last-defense layer - catches escapes from earlier quality gates.
 *
 * `changedLinesByFile` (optional): a Map or plain object keyed by the same paths as `testFiles`,
 * each value a Set (or array) of the 1-based line numbers this run added or modified. A critical
 * finding blocks (`ok: false`) only when it sits on a changed line; findings outside the set are
 * still returned, tagged `changedByThisRun: false`. A file with NO entry — or a two-argument
 * call — is analysed whole-file and every critical finding blocks, exactly as before (fail closed).
 */
export function analyzeTestQuality(projectRoot, testFiles, changedLinesByFile = null) {
  const issues = [];
  const warnings = [];

  for (const testFile of testFiles) {
    const fullPath = path.join(projectRoot, testFile);
    if (!fs.existsSync(fullPath)) continue;

    const content = fs.readFileSync(fullPath, 'utf8');
    const perFile = analyzeTestContent(content, testFile, {
      changedLines: changedLinesFor(changedLinesByFile, testFile),
    });
    issues.push(...perFile.issues);
    warnings.push(...perFile.warnings);
  }

  const blockingIssues = issues.filter(isBlocking).length;
  return {
    ok: blockingIssues === 0,
    issues,
    warnings,
    summary: {
      filesAnalyzed: testFiles.length,
      criticalIssues: issues.length,
      // criticalIssues counts every finding, including non-blocking ones on lines
      // this run did not change; blockingIssues is the count that sets ok:false.
      blockingIssues,
      warnings: warnings.length,
    },
  };
}

// ── Changed-line derivation (used by rks_exec Layer D) ─────────────────────────

/** Split file content into lines; a trailing newline does not add an empty line. */
function splitLines(content) {
  const lines = content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 1 && lines[0] === '') return [];
  return lines;
}

// Upper bound on the LCS table (cells). Past it the diff is not computed and the
// file falls back to whole-file analysis (fail closed, and reported as such).
const MAX_DIFF_CELLS = 16_000_000;

/**
 * The set of 1-based line numbers in `afterContent` that this run added or modified,
 * derived from an observed line diff against `beforeContent` (the pre-apply content).
 *
 * - `{ newFile: true }`: the file did not exist before apply — every line 1..N is changed.
 * - pre-apply or post-apply content not obtainable (not a string), or the diff too
 *   large to compute: returns null — NO set, which analyzeTestQuality treats as fail closed.
 * - A pure deletion marks the line that now follows the deletion point (or the last line),
 *   so removing an assertion from a test still counts as a change to that test.
 */
export function deriveChangedLines(beforeContent, afterContent, { newFile = false } = {}) {
  if (typeof afterContent !== 'string') return null;
  const after = splitLines(afterContent);
  if (newFile) return new Set(after.map((_, k) => k + 1));
  if (typeof beforeContent !== 'string') return null;
  const before = splitLines(beforeContent);

  // Trim the common prefix and suffix; diff only the middle.
  let pre = 0;
  while (pre < before.length && pre < after.length && before[pre] === after[pre]) pre++;
  let suf = 0;
  while (
    suf < before.length - pre && suf < after.length - pre &&
    before[before.length - 1 - suf] === after[after.length - 1 - suf]
  ) suf++;
  const a = before.slice(pre, before.length - suf);
  const b = after.slice(pre, after.length - suf);

  const changed = new Set();
  const deletionGaps = []; // positions in `after` (0-based index of the following line)
  if (a.length === 0 && b.length === 0) return changed;
  if (a.length === 0) {
    b.forEach((_, k) => changed.add(pre + k + 1));
    return changed;
  }
  if (b.length === 0) {
    deletionGaps.push(pre);
  } else {
    const rows = a.length + 1;
    const cols = b.length + 1;
    if (rows * cols > MAX_DIFF_CELLS) return null;
    const table = new Uint32Array(rows * cols);
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        table[i * cols + j] = a[i] === b[j]
          ? table[(i + 1) * cols + j + 1] + 1
          : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; }
      else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) { deletionGaps.push(pre + j); i++; }
      else { changed.add(pre + j + 1); j++; }
    }
    while (j < b.length) { changed.add(pre + j + 1); j++; }
    if (i < a.length) deletionGaps.push(pre + j);
  }
  for (const gap of deletionGaps) {
    const prevLine = gap; // 1-based number of the line before the gap
    const nextLine = gap + 1; // 1-based number of the line after the gap
    if (changed.has(prevLine) || changed.has(nextLine)) continue; // part of a modification
    if (nextLine <= after.length) changed.add(nextLine);
    else if (prevLine >= 1) changed.add(prevLine);
  }
  return changed;
}

/**
 * Snapshot the pre-apply state of candidate test files, keyed by the path as given.
 * Each entry is `{ existed: false }` (the file will be created), `{ existed: true, content }`,
 * or `{ existed: true, error }` when it exists but could not be read.
 */
export function capturePreApplyTestSnapshot(projectRoot, files) {
  const snapshot = new Map();
  for (const file of files || []) {
    if (typeof file !== 'string' || !file) continue;
    const fullPath = path.isAbsolute(file) ? file : path.join(projectRoot, file);
    try {
      if (!fs.existsSync(fullPath)) {
        snapshot.set(file, { existed: false });
      } else {
        snapshot.set(file, { existed: true, content: fs.readFileSync(fullPath, 'utf8') });
      }
    } catch (err) {
      snapshot.set(file, { existed: true, error: err?.message || String(err) });
    }
  }
  return snapshot;
}

function snapshotEntryFor(snapshot, file) {
  if (!snapshot || typeof snapshot.get !== 'function') return undefined;
  if (snapshot.has(file)) return snapshot.get(file);
  const norm = path.normalize(file);
  for (const [key, value] of snapshot) {
    if (path.normalize(key) === norm) return value;
  }
  return undefined;
}

/**
 * For each applied test file, derive its changed-line set from the pre-apply snapshot and the
 * current (post-apply) content. A file whose set cannot be derived (no snapshot entry, unreadable
 * before or after, diff too large) gets NO entry and is listed in wholeFileFallbackFiles.
 */
export function deriveChangedLinesForFiles(projectRoot, testFiles, preApplySnapshot) {
  const changedLinesByFile = new Map();
  const wholeFileFallbackFiles = [];
  for (const file of testFiles || []) {
    const entry = snapshotEntryFor(preApplySnapshot, file);
    let afterContent = null;
    try {
      afterContent = fs.readFileSync(path.join(projectRoot, file), 'utf8');
    } catch {
      afterContent = null;
    }
    let set = null;
    if (entry && afterContent !== null) {
      if (entry.existed === false) set = deriveChangedLines(null, afterContent, { newFile: true });
      else set = deriveChangedLines(entry.content, afterContent);
    }
    if (set) changedLinesByFile.set(file, set);
    else wholeFileFallbackFiles.push(file);
  }
  return { changedLinesByFile, wholeFileFallbackFiles };
}

/**
 * Build the `staticAnalysis` report rks_exec Layer D returns, and console.warn what the gate
 * passed (ARCH R9, decision 2026-10-03): each whole-file fallback file, and each non-blocking
 * issue (a finding observed on a line this run did not change). Both arrays are always present.
 */
export function buildStaticAnalysisReport(staticResult, wholeFileFallbackFiles = [], { warn = console.warn } = {}) {
  const fallbacks = Array.isArray(wholeFileFallbackFiles) ? [...wholeFileFallbackFiles] : [];
  const issues = Array.isArray(staticResult?.issues) ? staticResult.issues : [];
  const nonBlockingIssues = issues.filter((issue) => !isBlocking(issue));
  for (const file of fallbacks) {
    warn(`[rks.exec] Static analysis: ${file} fell back to whole-file analysis (changed lines could not be derived) — every finding in it blocks`);
  }
  for (const issue of nonBlockingIssues) {
    warn(`[rks.exec] Static analysis non-blocking issue (line not changed by this run): ${issue.file}:${issue.line} ${issue.type}`);
  }
  return { nonBlockingIssues, wholeFileFallbackFiles: fallbacks };
}

/**
 * Run the test-quality checks over an in-memory test file string. This is the shared surface
 * the planner's pre-emit self-check reuses so it returns the same verdict analyzeTestQuality
 * would — the planner never emits a test its own gate would reject. `fileLabel` is used only for
 * the `file` field on findings.
 */
/**
 * 1-based line number of a character offset.
 *
 * backlog.feat.intervention-receipts-at-forced-exit-paths. Every issue this
 * module raised named a FILE and nothing else — no line, and for two of the six
 * types no snippet either. The operator was told a rule fired somewhere in a
 * file and had to grep to find where, on every gate failure. Location is
 * computed from the match offset, so it is measured rather than guessed.
 */
function lineAt(content, index) {
  if (typeof index !== 'number' || index < 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content[i] === '\n') line++;
  }
  return line;
}

/** The offending text at an offset, bounded and single-line. */
function snippetAt(content, index, fallback = '') {
  if (typeof index !== 'number' || index < 0) return fallback;
  const end = content.indexOf('\n', index);
  const raw = content.slice(index, end === -1 ? content.length : end).trim();
  return (raw || fallback).slice(0, 80);
}

/**
 * Whether an issue sits on a line this run changed.
 *
 * `null` — NOT `false` — when the changed-line set was not supplied. Returning
 * false there would assert "this code is pre-existing" without observing it,
 * which is the intent-sourced-status defect design.evidence-bound-reporting-invariant
 * prohibits. The caller that knows the changed set is the only one that can
 * answer, and it does not always know.
 *
 * With `endLine`, a finding about a whole construct (a test) counts as changed
 * when ANY line of it changed — editing a test's body changes that test even
 * though the finding is reported at its header line.
 */
function changedFlag(changedLines, line, endLine = line) {
  if (!changedLines || typeof changedLines.has !== 'function') return null;
  for (let l = line; l <= endLine; l++) {
    if (changedLines.has(l)) return true;
  }
  return false;
}

// Test-declaration call parsing (backlog.fix.test-static-analysis-unrecognised-test-forms-fail-closed;
// supersedes the TEST_CALLEE/TEST_CALL regex pair of backlog.fix.test-static-analysis-test-detection-blind-spots,
// which silently skipped every call it did not match). The callee: `it`/`test` or the
// xit/xtest/fit aliases, not preceded by an identifier character or '.', so submit(, emit(,
// protest(, fitness( and obj.it( are rejected. The member chain and the call are then parsed by
// balanced matching on the mask, not by a regex: a modifier argument, an options object and a
// destructured parameter list all nest brackets a regex cannot balance.
const TEST_CALLEE = /(?<![\w$.])(?:it|test|xit|xtest|fit)(?![\w$])/g;
// Modifiers that take no argument of their own.
const PLAIN_TEST_MODIFIERS = new Set(['only', 'skip', 'todo', 'concurrent', 'sequential', 'fails']);
// Modifiers that consume their own argument list (or, for .each, a tagged-template table)
// before the test call: it.each(table)(name, fn), it.skipIf(cond)(name, fn).
const CALL_TEST_MODIFIERS = new Set(['each', 'skipIf', 'runIf']);
const RECOGNISED_TEST_MODIFIERS =
  '.only, .skip, .todo, .concurrent, .sequential, .fails, .each(table), .skipIf(cond), .runIf(cond)';
const IDENTIFIER_AT = /[A-Za-z_$][\w$]*/y;
const ASYNC_AT = /async(?![\w$])/y;
const FUNCTION_AT = /function(?![\w$])\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\(/y;
// `function test(` / `async function* it(` declares a function named it/test; it is not a call.
const FUNCTION_KEYWORD_BEFORE = /\bfunction\s*\*?\s*$/;

function skipWhitespace(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/** Index of the ')' closing the '(' at `open`, or -1 when it never closes. Pass MASKED text. */
function closingParenIndex(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Index of the '}' closing a block body that starts at `bodyStart` (just past its '{'), by the
 * same brace-depth count analyzeTestContent has always used; text.length - 1 when it never closes.
 */
function blockBodyEnd(text, bodyStart) {
  let depth = 1;
  let pos = bodyStart;
  while (pos < text.length && depth > 0) {
    if (text[pos] === '{') depth++;
    else if (text[pos] === '}') depth--;
    pos++;
  }
  return pos - 1;
}

/**
 * Top-level argument ranges [start, end) of the call whose '(' is at `open` and ')' at `close`,
 * trimmed of whitespace. The empty final argument a trailing comma leaves is dropped.
 */
function splitTopLevelArgs(text, open, close) {
  const raw = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < close; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      raw.push([start, i]);
      start = i + 1;
    }
  }
  raw.push([start, close]);
  const args = raw.map(([s, e]) => {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    return [s, e];
  });
  const last = args[args.length - 1];
  if (last[0] === last[1]) args.pop();
  return args;
}

/** The name's [start, end): the interior of a quoted or template literal, else the whole argument. */
function testNameRange(text, [s, e]) {
  const q = text[s];
  if ((q === '"' || q === "'" || q === '`') && e - s >= 2 && text[e - 1] === q) return [s + 1, e - 1];
  return [s, e];
}

/**
 * The body of an inline-function callback occupying [start, end) of the mask, as
 * `{ bodyStart, bodyEnd }` (bodyEnd exclusive), or null when the argument is not an inline
 * function (a handler reference, a factory call, an options object). An expression-body arrow's
 * body is the rest of its own argument, so it is bounded by its call and never runs into the
 * next test.
 */
function inlineCallbackBody(text, start, end) {
  let i = start;
  ASYNC_AT.lastIndex = i;
  if (ASYNC_AT.test(text)) {
    const after = skipWhitespace(text, ASYNC_AT.lastIndex);
    if (!text.startsWith('=>', after)) i = after; // `async => ...` is a parameter named async
  }
  FUNCTION_AT.lastIndex = i;
  if (FUNCTION_AT.test(text)) {
    const close = closingParenIndex(text, FUNCTION_AT.lastIndex - 1);
    if (close === -1) return null;
    const brace = skipWhitespace(text, close + 1);
    if (brace >= end || text[brace] !== '{') return null;
    return { bodyStart: brace + 1, bodyEnd: blockBodyEnd(text, brace + 1) };
  }
  let p;
  if (text[i] === '(') {
    const close = closingParenIndex(text, i);
    if (close === -1 || close >= end) return null;
    p = close + 1;
  } else {
    IDENTIFIER_AT.lastIndex = i;
    if (!IDENTIFIER_AT.test(text)) return null;
    p = IDENTIFIER_AT.lastIndex;
  }
  p = skipWhitespace(text, p);
  if (!text.startsWith('=>', p)) return null;
  p = skipWhitespace(text, p + 2);
  if (p >= end) return null;
  if (text[p] === '{') return { bodyStart: p + 1, bodyEnd: blockBodyEnd(text, p + 1) };
  return { bodyStart: p, bodyEnd: end };
}

/**
 * Every test-declaration call in MASKED source, parsed once.
 * - `headers`: `{ index, nameRange, bodyStart, bodyEnd }` per call parsed as a test. `index` is
 *   the callee offset, `nameRange` the [start, end) of the name (read it from the ORIGINAL; the
 *   mask blanks literal interiors), and [bodyStart, bodyEnd) the callback body.
 * - `unrecognised`: `{ index, base, chainEnd, end, reason, detail, argRange?, nameArgRange?, argCount? }`
 *   per test-declaration call that could not be parsed. analyzeTestContent refuses each with
 *   unrecognised_test_form: a test the analyzer cannot read is never reported as clean.
 * A bodiless `.todo(name)` is neither (vitest runs nothing for it). A callee followed by neither
 * `(` nor `.` (an import specifier, a property key, a parameter) is not a call and is neither.
 */
function scanTestCalls(masked) {
  const headers = [];
  const unrecognised = [];
  const callee = new RegExp(TEST_CALLEE.source, 'g');
  let m;
  while ((m = callee.exec(masked)) !== null) {
    const index = m.index;
    if (FUNCTION_KEYWORD_BEFORE.test(masked.slice(Math.max(0, index - 40), index))) continue;
    const base = m[0];
    const modifiers = [];
    let problem = null;
    let p = index + base.length;
    for (;;) {
      const dot = skipWhitespace(masked, p);
      if (masked[dot] !== '.') break;
      const nameStart = skipWhitespace(masked, dot + 1);
      IDENTIFIER_AT.lastIndex = nameStart;
      if (!IDENTIFIER_AT.test(masked)) {
        problem = { reason: 'unknown_modifier', detail: '' };
        p = dot + 1;
        break;
      }
      const name = masked.slice(nameStart, IDENTIFIER_AT.lastIndex);
      p = IDENTIFIER_AT.lastIndex;
      modifiers.push(name);
      if (PLAIN_TEST_MODIFIERS.has(name)) continue;
      if (!CALL_TEST_MODIFIERS.has(name)) {
        problem = { reason: 'unknown_modifier', detail: name };
        break;
      }
      const argOpen = skipWhitespace(masked, p);
      if (masked[argOpen] === '(') {
        const close = closingParenIndex(masked, argOpen);
        if (close === -1) {
          problem = { reason: 'unterminated_call', detail: name };
          p = masked.length;
          break;
        }
        p = close + 1;
        continue;
      }
      if (name === 'each' && masked[argOpen] === '`') {
        const close = masked.indexOf('`', argOpen + 1);
        if (close !== -1) {
          p = close + 1;
          continue;
        }
      }
      problem = { reason: 'modifier_without_argument', detail: name };
      break;
    }
    const chainEnd = p;
    const open = skipWhitespace(masked, p);
    const next = masked[open];
    if (problem) {
      // Fail closed: an unrecognised chain is refused whenever it is called or chained further.
      // Deliberate gap: a chain followed by neither `(` nor `.` (a bare member reference such as
      // `it.foo;`) is not a call, registers no test, and so leaves nothing unchecked to refuse.
      // Aliasing (`const t = it.foo; t(...)`) is beyond what this lexical scan can follow.
      if (problem.reason === 'unterminated_call' || next === '(' || next === '.') {
        const close = next === '(' ? closingParenIndex(masked, open) : -1;
        unrecognised.push({ index, base, chainEnd, end: close === -1 ? chainEnd : close + 1, ...problem });
      }
      continue;
    }
    if (next !== '(') continue; // not a call: an import specifier, a reference, a property key
    const close = closingParenIndex(masked, open);
    if (close === -1) {
      unrecognised.push({ index, base, chainEnd, end: masked.length, reason: 'unterminated_call', detail: '' });
      continue;
    }
    // `test(a) {` is a method definition named test, not a call.
    if (masked[skipWhitespace(masked, close + 1)] === '{') continue;
    const args = splitTopLevelArgs(masked, open, close);
    if (args.length === 1 && modifiers.includes('todo')) {
      callee.lastIndex = close + 1; // bodiless it.todo(name): nothing runs, nothing to check
      continue;
    }
    const nameArgRange = args[0];
    if ((args.length === 2 || args.length === 3) && nameArgRange[1] > nameArgRange[0]) {
      const candidates = args.slice(1);
      let body = null;
      for (const arg of candidates) {
        body = inlineCallbackBody(masked, arg[0], arg[1]);
        if (body) break;
      }
      if (body) {
        headers.push({ index, nameRange: testNameRange(masked, nameArgRange), ...body });
        // Resume at the body start, as the old single pattern did, so a nested call is found.
        callee.lastIndex = body.bodyStart;
        continue;
      }
      // Name the LAST argument that is neither an object literal nor a number: vitest's order is
      // (name, options, fn), so an identifier options constant before the handler is skipped.
      const plain = candidates.filter(([s]) => !/[{\d]/.test(masked[s]));
      const argRange = plain[plain.length - 1] || candidates[candidates.length - 1];
      unrecognised.push({ index, base, chainEnd, end: close + 1, reason: 'callback_not_inline', detail: '', argRange, nameArgRange });
      continue;
    }
    unrecognised.push({ index, base, chainEnd, end: close + 1, reason: 'unparsed_arguments', detail: '', argCount: args.length, nameArgRange });
  }
  return { headers, unrecognised };
}

/** Whitespace-collapsed single line, capped. */
function oneLine(text, max = 120) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/**
 * The unrecognised_test_form issue for one call scanTestCalls could not parse. It names the call
 * (file, line, call text), says why it could not be read, and gives the recognised form to
 * rewrite it into, so the refusal carries its own remedy. `changedByThisRun` is measured, never
 * hard-coded; `blocksRegardlessOfChange` makes it block even when this run did not change the
 * call (AC5), because passing it there would pass a test nobody examined.
 */
function unrecognisedTestFormIssue(call, content, masked, fileLabel, changedLines) {
  const line = lineAt(masked, call.index);
  const endLine = lineAt(masked, Math.max(call.index, call.end - 1));
  const calleeText = oneLine(content.slice(call.index, call.chainEnd), 60);
  const callText = oneLine(content.slice(call.index, call.end));
  const nameText = call.nameArgRange && call.nameArgRange[1] > call.nameArgRange[0]
    ? oneLine(content.slice(call.nameArgRange[0], call.nameArgRange[1]), 60)
    : '"<test name>"';
  const notATest = `; if this is not a test declaration, rename \`${call.base}\` so it is not read as one`;
  let why;
  let remedy;
  switch (call.reason) {
    case 'callback_not_inline': {
      const cb = oneLine(content.slice(call.argRange[0], call.argRange[1]), 60);
      why = `its callback \`${cb}\` is not an inline function, so its body cannot be read for assertions`;
      remedy = `${calleeText}(${nameText}, () => { ... }) or ${calleeText}(${nameText}, async () => { ... }), with the body of \`${cb}\` and its expect() assertions written inside the braces`;
      break;
    }
    case 'unknown_modifier':
      why = `\`.${call.detail}\` is not a test modifier the analyzer recognises (recognised: ${RECOGNISED_TEST_MODIFIERS})`;
      remedy = `${call.base}(${nameText}, () => { ... }), or the same with a recognised modifier in place of \`.${call.detail}\`, for example ${call.base}.skipIf(cond)(${nameText}, () => { ... })${notATest}`;
      break;
    case 'modifier_without_argument':
      why = `\`.${call.detail}\` must be followed by its own argument list before the test call`;
      remedy = `${call.base}.${call.detail}(${call.detail === 'each' ? 'table' : 'cond'})(${nameText}, () => { ... })`;
      break;
    case 'unterminated_call':
      why = 'the call is never closed';
      remedy = `${calleeText}(${nameText}, () => { ... }) with its closing parenthesis${notATest}`;
      break;
    default:
      why = `it has ${call.argCount} argument(s) where (name, callback), (name, options, callback) or (name, callback, timeout) is expected`;
      remedy = `${calleeText}(${nameText}, () => { ... }) or ${calleeText}(${nameText}, { timeout: 5000 }, () => { ... })` +
        (call.argCount === 1 ? `, or ${call.base}.todo(${nameText}) for a placeholder with no body` : '') + notATest;
  }
  return {
    file: fileLabel,
    line,
    changedByThisRun: changedFlag(changedLines, line, endLine),
    blocksRegardlessOfChange: true,
    type: 'unrecognised_test_form',
    severity: 'critical',
    reason: call.reason,
    remedy,
    message: `Test call at ${fileLabel}:${line} was NOT checked: ${why}. Rewrite it as ${remedy}. Call: ${callText}`,
    snippet: snippetAt(content, call.index, callText),
  };
}

// expect(<numeric literal>) [.not] immediately before a `.toBe(` match.
const NUMERIC_LITERAL_LHS = /\bexpect\s*\(\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?\s*\)(?:\s*\.\s*not)?\s*$/;

export function analyzeTestContent(content, fileLabel = '<generated>', { changedLines = null } = {}) {
  const issues = [];
  const warnings = [];
  if (!content || typeof content !== 'string') {
    return { ok: true, issues, warnings };
  }
  changedLines = toLineSet(changedLines);

  // Every check runs on the masked copy; reported text comes from `content`.
  const masked = maskTestSource(content);

  // Pattern: Empty test bodies
  // The leading lookbehind rejects an identifier character or '.' before it/test, so
  // submit(, emit(, protest( and obj.it( are not tests.
  const emptyTestPattern = /(?<![\w$.])(?:it|test)\s*\(\s*['"`][^'"`]+['"`]\s*,\s*(?:async\s*)?\(\s*\)\s*=>\s*\{\s*\}\s*\)/g;
  // exec, not match: String.match with /g returns the matched TEXT and discards
  // every offset, so a line number is unrecoverable from it.
  let emptyMatch;
  while ((emptyMatch = emptyTestPattern.exec(masked)) !== null) {
    const line = lineAt(masked, emptyMatch.index);
    const endLine = lineAt(masked, emptyMatch.index + emptyMatch[0].length - 1);
    issues.push({
      file: fileLabel,
      line,
      changedByThisRun: changedFlag(changedLines, line, endLine),
      type: 'empty_test',
      severity: 'critical',
      message: 'Empty test body - test does nothing',
      snippet: content.slice(emptyMatch.index, emptyMatch.index + emptyMatch[0].length).slice(0, 80),
    });
  }

  // Pattern: No assertions
  // Every test-declaration call is parsed once, on the mask (scanTestCalls). A parsed header gets
  // the per-test checks below; a call that cannot be parsed is refused after this loop with
  // unrecognised_test_form, so no test escapes these checks by being written in an unread form.
  const { headers: testHeaders, unrecognised: unrecognisedTestCalls } = scanTestCalls(masked);
  for (const headerMatch of testHeaders) {
    const [nameStart, nameEnd] = headerMatch.nameRange;
    const testName = content.slice(nameStart, nameEnd);
    const headerLine = lineAt(masked, headerMatch.index);
    const bodyStart = headerMatch.bodyStart;
    // The body runs to the callback's closing '}' (a block body, by brace-depth counting) or to
    // the end of its expression (an expression-body arrow); scanTestCalls measured both on the mask.
    const bodyEnd = headerMatch.bodyEnd;
    const testBody = masked.slice(bodyStart, bodyEnd);
    const endLine = lineAt(masked, Math.max(bodyStart, bodyEnd));
    const testChanged = changedFlag(changedLines, headerLine, endLine);

    // Check for assertions
    const hasExpect = /expect\s*\(/.test(testBody);
    const hasAssert = /assert[\.(]/.test(testBody);
    const hasThrow = /toThrow|rejects/.test(testBody);

    if (!hasExpect && !hasAssert && !hasThrow) {
      issues.push({
        file: fileLabel,
        line: headerLine,
        changedByThisRun: testChanged,
        type: 'no_assertions',
        severity: 'critical',
        message: `Test "${testName}" has no assertions`,
        snippet: snippetAt(content, headerMatch.index, `it("${testName}")`),
        testName,
      });
    } else if (hasLoopOnlyAssertion(testBody)) {
      // Assertion(s) exist but ALL sit inside an iteration body — may never execute on an empty
      // collection (the observed bug: a loop-body test with no executing assertion). Collect
      // failures in the loop and assert once outside it (expect(failures).toEqual([])).
      issues.push({
        file: fileLabel,
        line: headerLine,
        changedByThisRun: testChanged,
        type: 'iteration_only_assertion',
        severity: 'critical',
        snippet: snippetAt(content, headerMatch.index, `it("${testName}")`),
        message: `Test "${testName}" only asserts inside the braced body of an iteration construct (for, while, or a .forEach callback) — it may never execute on an empty collection. Collect failures in the loop and assert once outside it (e.g. expect(failures).toEqual([])). An iteration body without braces (a single-statement loop) is exempt from this check.`,
        testName,
      });
    }

    // Warning: Single assertion
    const assertionCount = (testBody.match(/expect\s*\(/g) || []).length +
                          (testBody.match(/assert[\.(]/g) || []).length;
    if (assertionCount === 1) {
      warnings.push({
        file: fileLabel,
        line: headerLine,
        changedByThisRun: testChanged,
        type: 'single_assertion',
        severity: 'warning',
        message: `Test "${testName}" has only 1 assertion`,
        snippet: snippetAt(content, headerMatch.index, `it("${testName}")`),
        testName,
      });
    }
  }

  // Pattern: Unrecognised test form — a test-declaration call scanTestCalls could not parse.
  // It got none of the per-test checks above, so it is refused, never passed: the issue names
  // the call and the recognised form to rewrite it into, and blocks whether or not this run
  // changed it (blocksRegardlessOfChange; AC5 of backlog.fix.test-static-analysis-unrecognised-test-forms-fail-closed).
  for (const call of unrecognisedTestCalls) {
    issues.push(unrecognisedTestFormIssue(call, content, masked, fileLabel, changedLines));
  }

  // Pattern: Exact-float equality — expect(x).toBe(10.22) on a computed value is fragile
  // (floating-point equality). Only non-integer decimal literals trigger; integer .toBe(3) is
  // exempt, and so is a NUMERIC-LITERAL left-hand side (expect(1.5).toBe(1.5) compares two
  // literals and is not fragile). A named constant on the left still fires (decision 2026-10-02).
  // Runs on the mask, so a .toBe(10.22) inside a comment or string is not a finding.
  const floatEqPattern = /\.toBe\(\s*(-?(?:\d+\.\d+|\.\d+))\s*\)/g;
  let floatMatch;
  while ((floatMatch = floatEqPattern.exec(masked)) !== null) {
    const lhsWindow = masked.slice(Math.max(0, floatMatch.index - 200), floatMatch.index);
    if (NUMERIC_LITERAL_LHS.test(lhsWindow)) continue;
    const literal = floatMatch[1];
    const precision = (literal.split('.')[1] || '').length;
    const floatLine = lineAt(masked, floatMatch.index);
    issues.push({
      file: fileLabel,
      line: floatLine,
      changedByThisRun: changedFlag(changedLines, floatLine),
      type: 'float_exact_equality',
      severity: 'critical',
      message: `Exact-float equality expect(...).toBe(${literal}) is fragile for computed values — use toBeCloseTo(${literal}, ${precision}) instead (precision ${precision} = the literal's decimal places).`,
      snippet: content.slice(floatMatch.index, floatMatch.index + floatMatch[0].length),
    });
  }

  // Pattern: Mock-only tests (calls mock but never asserts result)
  const mockPattern = /vi\.fn\(\)|jest\.fn\(\)|sinon\.stub\(\)/g;
  const firstMock = mockPattern.exec(masked);
  if (firstMock) {
    const mockLine = lineAt(masked, firstMock.index);
    // Check if mocks are verified
    const hasVerification = /toHaveBeenCalled|calledWith|toHaveBeenCalledWith|called\b/.test(masked);
    const hasResultAssertion = /expect\([^)]*\)\.(?:toBe|toEqual|toMatch|toContain|toBeDefined)/.test(masked);

    if (!hasVerification && !hasResultAssertion) {
      warnings.push({
        file: fileLabel,
        line: mockLine,
        changedByThisRun: changedFlag(changedLines, mockLine),
        type: 'unverified_mocks',
        severity: 'warning',
        message: 'Tests use mocks but may not verify behavior',
        snippet: snippetAt(content, firstMock.index, firstMock[0]),
      });
    }
  }

  return { ok: issues.filter(isBlocking).length === 0, issues, warnings };
}
