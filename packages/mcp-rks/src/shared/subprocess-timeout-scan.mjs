/**
 * Deterministic subprocess-timeout scan for the ship review's [process] reconciliation.
 * Same rule as findViolations in tests/unit/subprocess-timeout-convention.test.mjs:
 * a spawn-family call needs a `timeout:` key inside its parentheses (15-line look-ahead)
 * or a `// timeout-opt-out: <reason>` comment on its line or the line above.
 * backlog.fix.ship-review-reconciles-subprocess-timeout-criterion
 */
export const SPAWN_FAMILY_RE = /(?<![\w.])(spawnSync|spawn|execSync|exec|fork)\s*\(/g;

const OPT_OUT_RE = /\/\/\s*timeout-opt-out:\s*(\S.*)/;
/** The requirement must be about spawns in TEST files: "subprocess spawn(s) in [the] test file(s) ... explicit timeout". */
const TIMEOUT_REQUIREMENT_RE = /subprocess\s+spawns?\s+in\s+(?:the\s+|a\s+|each\s+|every\s+)?test\s+files?\b.*\bexplicit\s+timeout/i;
/** A JavaScript or TypeScript path named in requirement text. */
const CODE_PATH_RE = /[\w./-]*[\w-]\.(?:[cm]?[jt]s|[jt]sx)\b/g;

/**
 * Basename of a JavaScript or TypeScript test file: `*.test.<ext>` or `*.spec.<ext>` with ext
 * js/mjs/cjs/ts/mts/cts/jsx/tsx. Snapshots (`*.test.mjs.snap`) and dot-hierarchy notes
 * (`backlog.test.x.md`) do not match: they hold no subprocess spawns to scan.
 */
export const TEST_CODE_FILE_BASENAME_RE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * True when a [process] requirement is the QA-standard subprocess-timeout requirement about
 * TEST files. False when the wording does not name test files, or when the text names a
 * JavaScript/TypeScript path that is not a test file: the scan reads only changed test files,
 * so it must not decide a requirement about spawns in a source module.
 */
export function isSubprocessTimeoutRequirement(text) {
  if (typeof text !== 'string' || !TIMEOUT_REQUIREMENT_RE.test(text)) return false;
  for (const m of text.matchAll(CODE_PATH_RE)) {
    const base = m[0].slice(m[0].lastIndexOf('/') + 1);
    if (!TEST_CODE_FILE_BASENAME_RE.test(base)) return false;
  }
  return true;
}

/** Every spawn-family call lacking a timeout key or opt-out comment, as { line, fn } (1-based). */
export function findSubprocessTimeoutViolations(src) {
  const lines = String(src ?? '').split('\n');
  const stripped = lines.map((l) => {
    const idx = l.indexOf('//');
    return idx === -1 ? l : l.slice(0, idx);
  });
  const violations = [];
  for (let i = 0; i < stripped.length; i++) {
    const line = stripped[i];
    for (const m of line.matchAll(SPAWN_FAMILY_RE)) {
      const before = line.slice(0, m.index);
      if ((before.match(/"/g) || []).length % 2 === 1) continue;
      if ((before.match(/'/g) || []).length % 2 === 1) continue;
      if ((before.match(/`/g) || []).length % 2 === 1) continue;
      const window = line.slice(Math.max(0, m.index - 40), m.index + 20);
      if (/function\s+\w+\s*\(/.test(window)) continue;
      if (/(const|let|var)\s+\w+\s*=\s*(function|\([^)]*\)\s*=>)/.test(line)) continue;
      let hasTimeout = false;
      let depth = 0;
      let started = false;
      outer: for (let j = i; j < Math.min(i + 15, stripped.length); j++) {
        const seg = j === i ? stripped[j].slice(m.index) : stripped[j];
        if (/\btimeout\s*:/.test(seg)) hasTimeout = true;
        for (const ch of seg) {
          if (ch === '(') { depth++; started = true; }
          else if (ch === ')') { depth--; if (started && depth === 0) break outer; }
        }
      }
      const hasOptOut = OPT_OUT_RE.test(lines[i] || '') || OPT_OUT_RE.test(lines[i - 1] || '');
      if (!hasTimeout && !hasOptOut) violations.push({ line: i + 1, fn: m[1] });
    }
  }
  return violations;
}

/**
 * Decidability rule for the subprocess-timeout scan (ARCH rounds 2 and 3, Item 10).
 * `covered` may be recorded only when every way a source obtains subprocess capability is
 * visible to findSubprocessTimeoutViolations. The ONLY accepted access is a plain named import
 * of the detector-visible names from 'child_process' or 'node:child_process', on one line or
 * several, with no `as` rename and no other export named:
 *   import { spawnSync, spawn } from 'node:child_process';
 * Everything else that can reach a subprocess is reported by findUndecidedSubprocessCalls.
 */
const DETECTED_NAMES = new Set(['spawnSync', 'spawn', 'execSync', 'exec', 'fork']);
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const PLAIN_CP_IMPORT_RE = /\bimport\s*\{([^{}]*)\}\s*from\s*(['"])(?:node:)?child_process\2/g;
const CHILD_PROCESS_REF_RE = /child_process/g;
const EXECA_REF_RE = /\bexeca\w*/g;
/** Call forms SPAWN_FAMILY_RE never matches. `.exec(` on any receiver but cp / childProcess / child_process is RegExp#exec. */
const UNDECIDED_CALL_RE =
  /\b(execFileSync|execFile)\s*\(|\.(spawnSync|spawn|execSync|fork)\s*\(|\b(?:cp|childProcess|child_process)\.(exec)\s*\(/g;
const DEFINITION_LINE_RE = /(const|let|var)\s+\w+\s*=\s*(function|\([^)]*\)\s*=>)/;
const FUNCTION_WINDOW_RE = /function\s+\w+\s*\(/;
const TIMEOUT_KEY_RE = /\btimeout\s*:/;
const LOOK_AHEAD_LINES = 15;

/** Mirror of findSubprocessTimeoutViolations' skips: true when it passes over the match at `index` of comment-stripped `line` unchecked. */
function detectorSkips(line, index) {
  const before = line.slice(0, index);
  if ((before.match(/"/g) || []).length % 2 === 1) return true;
  if ((before.match(/'/g) || []).length % 2 === 1) return true;
  if ((before.match(/`/g) || []).length % 2 === 1) return true;
  if (FUNCTION_WINDOW_RE.test(line.slice(Math.max(0, index - 40), index + 20))) return true;
  return DEFINITION_LINE_RE.test(line);
}

/** Mirror of findSubprocessTimeoutViolations' look-ahead: whether it finds a `timeout:` key for the match at stripped[i], index. */
function detectorSeesTimeout(stripped, i, index) {
  let depth = 0;
  let started = false;
  for (let j = i; j < Math.min(i + LOOK_AHEAD_LINES, stripped.length); j++) {
    const seg = j === i ? stripped[j].slice(index) : stripped[j];
    if (TIMEOUT_KEY_RE.test(seg)) return true;
    for (const ch of seg) {
      if (ch === '(') {
        depth++;
        started = true;
      } else if (ch === ')') {
        depth--;
        if (started && depth === 0) return false;
      }
    }
  }
  return false;
}

/**
 * Whether the call's OWN argument list, from the `(` at stripped[i][open] to its matching `)`,
 * holds a `timeout:` key outside string literals and block comments. null when the list does not
 * close within the look-ahead window or a '...' / "..." literal is not closed on its line.
 */
function ownArgsHaveTimeout(stripped, i, open) {
  let depth = 0;
  let quote = null;
  let inBlock = false;
  let code = '';
  for (let j = i; j < Math.min(i + LOOK_AHEAD_LINES, stripped.length); j++) {
    const line = stripped[j];
    for (let k = j === i ? open : 0; k < line.length; k++) {
      const ch = line[k];
      if (inBlock) {
        if (ch === '*' && line[k + 1] === '/') {
          inBlock = false;
          k++;
        }
        continue;
      }
      if (quote) {
        if (ch === '\\') k++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && line[k + 1] === '*') {
        inBlock = true;
        k++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        code += ' ';
        continue;
      }
      code += ch;
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) return TIMEOUT_KEY_RE.test(code);
    }
    if (quote === "'" || quote === '"') return null;
    code += '\n';
  }
  return null;
}

/** A subprocess-capable form in text the `//` cut hides: any spawn-family / execFile call, child_process, execa. */
const HIDDEN_FORM_RE = /\b(spawnSync|spawn|execSync|execFileSync|execFile|exec|fork)\s*\(|(child_process)|\b(execa\w*)/g;

/**
 * Per line, the index of the first `//` when that `//` sits inside a string literal or a block
 * comment (so it is NOT the start of a line comment), else -1. Both detectors cut each line at the
 * first `//`; when that cut falls inside a string (a URL, say), code after it on the same line is
 * hidden from them. Template literals and block comments carry across lines; '...' and "..." do not.
 */
function hiddenCutIndexes(lines) {
  const out = [];
  let quote = null;
  let inBlock = false;
  for (const l of lines) {
    if (quote === "'" || quote === '"') quote = null;
    const cut = l.indexOf('//');
    let hidden = -1;
    let decided = cut === -1;
    for (let k = 0; k < l.length; k++) {
      if (!decided && k >= cut) {
        decided = true;
        if (quote !== null || inBlock) hidden = cut;
      }
      const ch = l[k];
      if (inBlock) {
        if (ch === '*' && l[k + 1] === '/') {
          inBlock = false;
          k++;
        }
        continue;
      }
      if (quote) {
        if (ch === '\\') k++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && l[k + 1] === '/') break;
      if (ch === '/' && l[k + 1] === '*') {
        inBlock = true;
        k++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    }
    out.push(hidden);
  }
  return out;
}

/**
 * Every reason the scan cannot judge `src`, as { line, fn } (1-based), in source order, at most
 * one entry per line and fn. Text after `//` on a line is ignored, as in the detector.
 *   - fn 'child_process': `child_process` text outside an accepted plain named import (default,
 *     namespace or mixed import, require, vi.importActual, dynamic import, vi.mock factory,
 *     `spawnSync as X`, `{ spawnSync: X }`, a named import of execFileSync or any other export,
 *     a mention in a string or block comment).
 *   - fn = the identifier: any identifier beginning with execa (import, require, call, mention).
 *   - fn = the call name: execFileSync( / execFile( with any receiver; a member spawn-family call
 *     (.spawnSync( .spawn( .execSync( .fork( ); .exec( on cp / childProcess / child_process.
 *   - fn = the bound name, for a name an accepted import binds: a reference that is not a call; a
 *     call whose own argument list cannot be read; a call the detector skips with no `timeout:` key
 *     in its own arguments; a call whose own arguments and the detector's look-ahead disagree about
 *     a `timeout:` key. A call with a `// timeout-opt-out:` comment on its line or the line above is
 *     accepted, as in the detector.
 *   - fn = the name (or 'child_process'): a subprocess-capable form after a `//` that sits inside a
 *     string literal or block comment, which the line cut hides (for example after a URL).
 * [] means the source obtains subprocess capability only through calls the detector judges as a
 * read of each call's own arguments would. Boundary: only this source is read; a spawn inside a
 * local helper module it imports is not in the test file and is not followed.
 */
export function findUndecidedSubprocessCalls(src) {
  const lines = String(src ?? '').split('\n');
  const code = lines.map((l) => {
    const idx = l.indexOf('//');
    return idx === -1 ? l : l.slice(0, idx);
  });
  const starts = [];
  let offset = 0;
  for (const l of code) {
    starts.push(offset);
    offset += l.length + 1;
  }
  const text = code.join('\n');
  const lineAt = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const found = [];
  const report = (pos, fn) => found.push({ pos, line: lineAt(pos) + 1, fn });

  // (1) The only accepted access: a plain named import of detector-visible names.
  const accepted = [];
  const bound = new Set();
  for (const m of text.matchAll(PLAIN_CP_IMPORT_RE)) {
    const names = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    if (names.length === 0 || !names.every((n) => IDENT_RE.test(n) && DETECTED_NAMES.has(n))) continue;
    accepted.push([m.index, m.index + m[0].length]);
    for (const n of names) bound.add(n);
  }
  const inAccepted = (pos) => accepted.some(([a, b]) => pos >= a && pos < b);

  // (a) any other child_process text, (b) any execa identifier, (c) call forms SPAWN_FAMILY_RE never matches.
  for (const m of text.matchAll(CHILD_PROCESS_REF_RE)) if (!inAccepted(m.index)) report(m.index, 'child_process');
  for (const m of text.matchAll(EXECA_REF_RE)) report(m.index, m[0]);
  for (const m of text.matchAll(UNDECIDED_CALL_RE)) report(m.index, m[1] || m[2] || m[3]);

  // (d) every reference to a bound name must be a call whose timeout verdict the detector reaches correctly.
  if (bound.size > 0) {
    const refRe = new RegExp(`(?<![\\w$.])(${[...bound].join('|')})(?![\\w$])`, 'g');
    for (const m of text.matchAll(refRe)) {
      if (inAccepted(m.index)) continue;
      const i = lineAt(m.index);
      const col = m.index - starts[i];
      const paren = /^\s*\(/.exec(code[i].slice(col + m[1].length));
      if (!paren) {
        report(m.index, m[1]);
        continue;
      }
      if (OPT_OUT_RE.test(lines[i] || '') || OPT_OUT_RE.test(lines[i - 1] || '')) continue;
      const own = ownArgsHaveTimeout(code, i, col + m[1].length + paren[0].length - 1);
      if (own === null) report(m.index, m[1]);
      else if (detectorSkips(code[i], col)) {
        if (!own) report(m.index, m[1]);
      } else if (detectorSeesTimeout(code, i, col) !== own) report(m.index, m[1]);
    }
  }

  // (e) a `//` inside a string literal or block comment hides the rest of its line from both
  // detectors' cut; any subprocess-capable form there is reported (fn = the name, or child_process).
  // Fail closed (backlog.fix.subprocess-timeout-scan-regex-literal-cut-fail-closed): a cut that
  // hiddenCutIndexes places outside strings and block comments still counts as a real line comment
  // only when no `/` precedes it on its line. An earlier `/` may open a regex literal, which
  // hiddenCutIndexes does not model: a regex ending in an escaped slash puts the cut on that escape,
  // and a quote inside a regex flips its quote state so a URL's `//` reads as outside a string. The
  // scan cannot tell a regex literal from a division, so a form after such a cut is undecidable.
  // The rule is deliberately coarse: an earlier `/` anywhere on the line, including one inside a
  // string literal (a path such as 'a/b'), makes a trailing comment that mentions a subprocess form
  // undecidable, because the quote tracking that would clear it is the same tracking a regex can desync.
  // Fail closed across lines (backlog.fix.subprocess-timeout-scan-cross-line-template-desync):
  // hiddenCutIndexes carries template state into later lines and toggles it on every backtick it reads
  // outside a '...' or "..." string and a block comment. A backtick it misreads (inside a regex literal,
  // inside a string in a template expression, in JSX text) desyncs that state for every later line, and
  // a URL's `//` inside a later template then reads as a real line comment. So once a line holds a
  // backtick ANYWHERE in its raw text, a `//` cut on any LATER line is undecidable when a subprocess
  // form follows it. The raw line is used, not a reconstruction of the text hiddenCutIndexes scanned:
  // the scanner can step past a line's first `//` (a block comment closed by `*//`) and keep scanning,
  // and the text it scans is always a prefix of the raw line. No resynchronisation point is defined, so
  // the flag holds to the end of the source. Deliberately coarse: after any template literal, a later
  // trailing comment that mentions a subprocess form is undecidable.
  const hidden = hiddenCutIndexes(lines);
  let templateDesync = false;
  for (let i = 0; i < lines.length; i++) {
    let cut = hidden[i];
    if (cut === -1) {
      const idx = lines[i].indexOf('//');
      if (idx !== -1 && (templateDesync || lines[i].slice(0, idx).includes('/'))) cut = idx;
    }
    if (lines[i].includes('`')) templateDesync = true;
    if (cut === -1) continue;
    for (const m of lines[i].slice(cut).matchAll(HIDDEN_FORM_RE)) {
      report(starts[i] + cut, m[1] || m[2] || m[3]);
    }
  }

  found.sort((a, b) => a.pos - b.pos);
  const seen = new Set();
  const out = [];
  for (const f of found) {
    const key = `${f.line}:${f.fn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ line: f.line, fn: f.fn });
  }
  return out;
}

/**
 * True when the source holds both a `setTimeout(` call and a `.kill(` call: the shape of the
 * setTimeout kill guard the QA requirement accepts for spawn/execa. The scan cannot tie a guard
 * to a particular call, so a flagged call in such a source is undecidable, not a violation.
 */
export function hasSetTimeoutKillGuard(src) {
  const s = String(src ?? '');
  return /\bsetTimeout\s*\(/.test(s) && /\.kill\s*\(/.test(s);
}
