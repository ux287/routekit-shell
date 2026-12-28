/**
 * The telemetry mock triage classifier and its authoring-time guard
 * (backlog.feat.plan-ready-runs-authoring-guards).
 *
 * tests/unit/telemetry-global-mock-triage.test.mjs walks the tests/ tree and fails on any file that
 * consumes a globally mocked telemetry specifier without a verdict. It runs at ship (it is listed in
 * fullSuiteGate.testPaths), the first moment it can see a story's new or edited test file. This module
 * holds the classifier that test uses, moved here unchanged, and checkAuthoredFiles, which applies the same
 * rule to a story's authored blocks. .rks/project.json lists this module under
 * fullSuiteGate.authoringGuards, so rks_plan_ready, rks_test_block_check and rks_arch_verdict report the
 * failure while the story is still being written. One classifier, two callers.
 *
 * No imports: the guard runs in a plain node child process, outside vitest.
 */

export const BARREL = '@routekit/telemetry';
export const COLLECTOR = `${BARREL}/collector`;

/** The two specifiers tests/setup.mjs mocks suite-wide. */
export const GLOBALLY_MOCKED = [BARREL, COLLECTOR];

/**
 * Subpaths tests/setup.mjs does NOT mock — tests importing these resolve the real
 * modules, and must not be shadowed by a per-file mock without a stated reason.
 */
export const UNMOCKED_SUBPATHS = [
  'cost',
  'cost-report',
  'reports',
  'redact',
  'storage',
  'types',
  'export',
  'query',
  'commit-story-index',
].map((s) => `${BARREL}/${s}`);

// \x60 is a backtick. Written as an escape ON PURPOSE: a bare backtick here is a
// lone unpaired one in this file's own source, and the template-literal stripper
// below would pair it with the next backtick further down, silently deleting the
// code in between. Kept from the triage test, where that happened (fail-open).
const SPECIFIER_LITERAL = /(['"\x60])(@routekit\/telemetry(?:\/[A-Za-z0-9._-]+)*)\1/g;

// What precedes the opening quote decides the FORM of the reference.
const ESCAPE_CTX = /(?:vi|vitest)\s*\.\s*(?:importActual|unmock|doUnmock)\s*\(\s*$/;
const MOCK_CTX = /(?:vi|vitest)\s*\.\s*(?:mock|doMock)\s*\(\s*$/;
const IMPORT_CTX = /(?:\bfrom\s*$|\bimport\s*\(\s*$|\brequire\s*\(\s*$)/;

/**
 * Strip the positions where a specifier can LOOK like a module reference without
 * being one: whole-line comments, and single-line backtick template literals.
 * Line comments are only stripped for whole-line comments, never mid-line, so a
 * `//` inside a string (a URL) cannot silently swallow real code after it.
 *
 * @param {string} source
 * @returns {string}
 */
export function stripNonCodePositions(source) {
  const withoutComments = source
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .join('\n');

  // Single-line template literals only. A multi-line span would let ONE unpaired
  // backtick anywhere in a file swallow arbitrary code below it and hide a real
  // consumer — fail-open, the one direction a triage guard must never fail. Left
  // intact, a multi-line template can at worst produce a false positive, which
  // costs a verdict entry and nothing else.
  return withoutComments.replace(/`[^`\n]*`/g, '``');
}

/**
 * Classify one file's source. Anything in `from` / `import(` / `require(` /
 * `vi.mock(` position counts as consumption and demands a verdict (fail-closed).
 *
 * @param {string} rawSource
 * @returns {{consumed: string[], escaped: string[], shadowedUnmocked: string[], isConsumer: boolean, isUnshadowed: boolean}}
 */
export function classifySource(rawSource) {
  const source = stripNonCodePositions(rawSource);
  const consumed = new Set();
  const escaped = new Set();
  const shadowedUnmocked = new Set();

  for (const match of source.matchAll(SPECIFIER_LITERAL)) {
    const specifier = match[2];
    const before = source.slice(Math.max(0, match.index - 48), match.index);

    if (ESCAPE_CTX.test(before)) {
      escaped.add(specifier);
      continue;
    }

    const isMockTarget = MOCK_CTX.test(before);
    if (!isMockTarget && !IMPORT_CTX.test(before)) continue; // e.g. a bare string in an assertion

    if (GLOBALLY_MOCKED.includes(specifier)) {
      consumed.add(specifier);
    } else if (isMockTarget && UNMOCKED_SUBPATHS.includes(specifier)) {
      shadowedUnmocked.add(specifier);
    }
  }

  const consumedList = [...consumed].sort();
  return {
    consumed: consumedList,
    escaped: [...escaped].sort(),
    shadowedUnmocked: [...shadowedUnmocked].sort(),
    isConsumer: consumedList.length > 0,
    // Un-shadowed only if EVERY globally mocked specifier it consumes is escaped.
    // A file that unmocks the subpath but still imports the barrel is NOT clean.
    isUnshadowed: consumedList.length > 0 && consumedList.every((s) => escaped.has(s)),
  };
}

/** The triage test, whose VERDICTS map the guard reads. */
export const TRIAGE_TEST_PATH = 'tests/unit/telemetry-global-mock-triage.test.mjs';

/** A file needs a verdict when it consumes a globally mocked specifier without escaping it, or shadows an un-mocked subpath. */
export function needsVerdict(verdict) {
  return (verdict.isConsumer && !verdict.isUnshadowed) || verdict.shadowedUnmocked.length > 0;
}

/** The paths the triage test's walker scans: *.test.mjs, *.spec.mjs and setup.mjs under tests/, outside node_modules and dot-directories. */
export function isTriageScannedPath(rel) {
  if (typeof rel !== 'string' || !rel.startsWith('tests/')) return false;
  const parts = rel.split('/');
  if (parts.some((p) => p === 'node_modules' || p.startsWith('.'))) return false;
  const base = parts[parts.length - 1];
  return /\.(test|spec)\.mjs$/.test(base) || base === 'setup.mjs';
}

/**
 * The authoring-guard scope hook: the runner reports a target the story could not build as
 * authoring_guard_incomplete when this returns true. Same predicate checkAuthoredFiles filters on.
 */
export function scansPath(rel) {
  return isTriageScannedPath(rel);
}

/**
 * The VERDICTS keys in the triage test's source: each `  '<path>':` line between the line
 * `const VERDICTS = {` and the next `};` line. null when the map cannot be found.
 */
export function verdictKeysFromSource(source) {
  if (typeof source !== 'string') return null;
  const lines = source.split(/\r?\n/);
  const start = lines.indexOf('const VERDICTS = {');
  if (start === -1) return null;
  const keys = new Set();
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i] === '};') return keys;
    const m = /^ {2}'([^']+)':\s*$/.exec(lines[i]);
    if (m) keys.add(m[1]);
  }
  return null;
}

/**
 * The authoring guard. `files` are the story's targets as they will be once built; readRepoFile gives the
 * post-change triage test, so a VERDICTS entry the story adds counts. Reports each scanned file that needs a
 * verdict and has none, and each that has one and, as the story leaves it, no longer needs it.
 */
export function checkAuthoredFiles({ files, readRepoFile }) {
  const scanned = (Array.isArray(files) ? files : []).filter(
    (f) => f && isTriageScannedPath(f.path) && typeof f.content === 'string',
  );
  if (scanned.length === 0) return [];
  const keys = verdictKeysFromSource(readRepoFile(TRIAGE_TEST_PATH));
  const findings = [];
  for (const { path: rel, content } of scanned) {
    const verdict = classifySource(content);
    const needs = needsVerdict(verdict);
    if (keys === null) {
      if (needs) {
        findings.push({ file: rel, message: `${rel} needs a verdict, but the VERDICTS map in ${TRIAGE_TEST_PATH} could not be read, so it cannot be shown to have one.` });
      }
      continue;
    }
    if (needs && !keys.has(rel)) {
      const unescaped = verdict.consumed.filter((s) => !verdict.escaped.includes(s));
      const what = verdict.isConsumer && !verdict.isUnshadowed
        ? `consumes ${unescaped.join(', ')} without escaping it`
        : `mocks ${verdict.shadowedUnmocked.join(', ')}, which tests/setup.mjs leaves un-mocked`;
      findings.push({ file: rel, message: `${rel} ${what} and has no VERDICTS entry in ${TRIAGE_TEST_PATH}, so that test fails on it at ship. Escape the mock with vi.importActual or vi.unmock, or add a reasoned VERDICTS entry for ${rel} in the same story.` });
    } else if (!needs && keys.has(rel)) {
      findings.push({ file: rel, message: `${rel} has a VERDICTS entry in ${TRIAGE_TEST_PATH} but, as this story leaves it, no longer needs one, so that test fails on the stale entry at ship. Remove the entry in the same story.` });
    }
  }
  return findings;
}
