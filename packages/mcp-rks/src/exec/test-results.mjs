/**
 * Per-test result collection for the declared-red baseline
 * (backlog.feat.exec-declared-red-baseline-tests). Pure functions only: no spawning,
 * no file writes. A result is `available: true` only when observed output proves it complete.
 *
 * Every ambiguity resolves to a REFUSAL, never a false proof: `passed` is populated only from
 * suffix-free PASSED lines, a mis-split id either lands an undeclared id in the failing set
 * (baseline_failed) or leaves a declared id unobserved (id_not_observed), and a spurious or
 * missing outcome line changes a parsed count (count_mismatch).
 */
import path from "path";
import { createHash } from "crypto";

export const UNAVAILABLE = (reason) => ({ available: false, reason, failed: [], passed: [], skipped: [] });

/** Split a baselineRedTests entry into { file, testId|null, style }. */
export function parseDeclaredEntry(entry) {
  if (entry.includes("::")) return { file: entry.split("::")[0], testId: entry, style: "pytest" };
  if (entry.includes(" > ")) return { file: entry.split(" > ")[0], testId: entry, style: "vitest" };
  return { file: entry, testId: null, style: "file" };
}

// ── pytest short test summary (-rA) ─────────────────────────────────

const SUMMARY_HEADER = /^=+ short test summary info =+$/;
const COUNTS_LINE = /^(?:=+ )?(no tests ran|\d+ [a-z]+(?:, \d+ [a-z]+)*) in \d+(?:\.\d+)?s(?: \([^)]*\))?(?: =+)?$/;
const SEPARATOR_LINE = /^[=-]{3,}/;
const OUTCOME_LINE = /^(PASSED|FAILED|ERROR|XFAIL|XPASS) (\S.*)$/;
const SKIP_LINE = /^SKIPPED \[(\d+)\] \S/;
// Lines whose untrimmed message (running_on_ci) may continue onto following lines.
const CONTINUABLE = new Set(["FAILED", "ERROR", "XFAIL"]);
// Final-line term → the parsed-line bucket it is reconciled against.
const RECONCILED_TERMS = {
  passed: "passed", failed: "failed", error: "error", errors: "error",
  skipped: "skipped", xfailed: "xfailed", xpassed: "xpassed",
};

/**
 * The id rule. FAILED/ERROR/XFAIL separate the message with " - ", XPASS with a plain space,
 * PASSED carries no suffix at all. A parametrized id is kept whole: the shortest prefix ending
 * in "]" that is followed by the separator or end-of-line.
 */
function splitOutcomeId(word, rest) {
  if (word === "PASSED") return rest;
  const sep = word === "XPASS" ? " " : " - ";
  const firstSep = rest.indexOf(sep);
  const prefix = firstSep === -1 ? rest : rest.slice(0, firstSep);
  const lastColons = prefix.lastIndexOf("::");
  const segment = lastColons === -1 ? prefix : prefix.slice(lastColons + 2);
  if (segment.includes("[")) {
    for (let j = rest.indexOf("]"); j !== -1; j = rest.indexOf("]", j + 1)) {
      if (j + 1 === rest.length || rest.startsWith(sep, j + 1)) return rest.slice(0, j + 1);
    }
  }
  return prefix;
}

/** An outcome id's path part (before the first "::") must hold no ":" — rejects log lines. */
function idPathIsValid(id) {
  const cut = id.indexOf("::");
  return !(cut === -1 ? id : id.slice(0, cut)).includes(":");
}

const uniq = (xs) => [...new Set(xs)];

/**
 * Parse pytest's `-rA` short test summary out of runProjectTests output (already ANSI-stripped).
 * Returns { available: true, runner, source, passed, failed, error, failing, xfailed, xpassed,
 * skipped: [], skippedCount, deselectedCount } or UNAVAILABLE(reason).
 */
export function parsePytestSummary(output) {
  const lines = String(output || "").split("\n").map((l) => l.replace(/\r$/, ""));

  let header = -1;
  lines.forEach((l, i) => { if (SUMMARY_HEADER.test(l)) header = i; });
  if (header === -1) {
    const counts = lines.filter((l) => COUNTS_LINE.test(l));
    const last = counts.length > 0 ? counts[counts.length - 1].match(COUNTS_LINE)[1] : null;
    if (last === "no tests ran") return pytestResult({ passed: [], failed: [], error: [], xfailed: [], xpassed: [], skippedCount: 0, deselectedCount: 0 });
    return { ...UNAVAILABLE("summary_absent"), runner: "pytest" };
  }

  const sets = { passed: [], failed: [], error: [], xfailed: [], xpassed: [] };
  const lineCounts = { passed: 0, failed: 0, error: 0, skipped: 0, xfailed: 0, xpassed: 0 };
  const BUCKET = { PASSED: "passed", FAILED: "failed", ERROR: "error", XFAIL: "xfailed", XPASS: "xpassed" };
  let lastClassified = null;
  let regionEnd = lines.length;

  for (let i = header + 1; i < lines.length; i++) {
    const line = lines[i];
    if (SEPARATOR_LINE.test(line) || COUNTS_LINE.test(line)) { regionEnd = i; break; }
    // A blank line carries no outcome; the count reconciliation still backstops it.
    if (line.trim() === "") continue;

    const outcome = line.match(OUTCOME_LINE);
    if (outcome) {
      const id = splitOutcomeId(outcome[1], outcome[2]);
      if (idPathIsValid(id)) {
        const bucket = BUCKET[outcome[1]];
        sets[bucket].push(id);
        lineCounts[bucket]++;
        lastClassified = outcome[1];
        continue;
      }
    }
    const skip = line.match(SKIP_LINE);
    if (skip) {
      lineCounts.skipped += parseInt(skip[1], 10);
      lastClassified = "SKIPPED";
      continue;
    }
    if (CONTINUABLE.has(lastClassified)) continue; // message continuation — ignored
    return { ...UNAVAILABLE("unrecognized_summary_line"), runner: "pytest" };
  }

  let countsText = null;
  for (let i = regionEnd; i < lines.length; i++) {
    const m = lines[i].match(COUNTS_LINE);
    if (m) { countsText = m[1]; break; }
  }
  if (countsText === null) return { ...UNAVAILABLE("summary_counts_absent"), runner: "pytest" };

  const terms = { passed: 0, failed: 0, error: 0, skipped: 0, xfailed: 0, xpassed: 0 };
  let deselectedCount = 0;
  for (const { value, term } of countsTerms(countsText)) {
    if (term === "rerun" || term === "reruns") return { ...UNAVAILABLE("rerun_not_supported"), runner: "pytest" };
    if (term === "warning" || term === "warnings") continue;
    if (term === "deselected") { deselectedCount += value; continue; }
    const bucket = RECONCILED_TERMS[term];
    if (!bucket) return { ...UNAVAILABLE("unrecognized_summary_term"), runner: "pytest" };
    terms[bucket] += value;
  }
  for (const k of Object.keys(terms)) {
    if (terms[k] !== lineCounts[k]) return { ...UNAVAILABLE("count_mismatch"), runner: "pytest" };
  }

  return pytestResult({ ...sets, skippedCount: lineCounts.skipped, deselectedCount });
}

/** Split a COUNTS_LINE body ("3 failed, 57 passed") into [{ value, term }]; "no tests ran" has no terms. */
function countsTerms(countsText) {
  if (countsText === "no tests ran") return [];
  return countsText.split(", ").map((part) => {
    const [n, term] = part.split(" ");
    return { value: parseInt(n, 10), term };
  });
}

/**
 * Numeric outcome counts from pytest's LAST final counts line (COUNTS_LINE). Unlike
 * parsePytestSummary it needs no -rA short summary and never refuses on a term: passed, failed,
 * error/errors, skipped, xfailed and xpassed are read (0 when absent, all 0 for "no tests ran");
 * warnings, deselected, rerun/reruns and unrecognised terms are ignored.
 * Returns { available: true, passed, failed, error, skipped, xfailed, xpassed } or
 * { available: false, reason: "no_output" | "no_summary_line" }.
 */
export function parsePytestCounts(output) {
  if (output === null || output === undefined || output === "") return { available: false, reason: "no_output" };
  const lines = String(output).split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => COUNTS_LINE.test(l));
  if (lines.length === 0) return { available: false, reason: "no_summary_line" };
  const counts = { available: true, passed: 0, failed: 0, error: 0, skipped: 0, xfailed: 0, xpassed: 0 };
  for (const { value, term } of countsTerms(lines[lines.length - 1].match(COUNTS_LINE)[1])) {
    const bucket = RECONCILED_TERMS[term];
    if (bucket) counts[bucket] += value;
  }
  return counts;
}

/** Apply the dual-outcome rule (a PASSED id also FAILED/ERROR is failing) and shape the result. */
function pytestResult({ passed, failed, error, xfailed, xpassed, skippedCount, deselectedCount }) {
  const failing = uniq([...failed, ...error]);
  return {
    available: true,
    runner: "pytest",
    source: "pytest_short_summary",
    passed: uniq(passed).filter((id) => !failing.includes(id)),
    failed: uniq(failed),
    error: uniq(error),
    failing,
    xfailed: uniq(xfailed),
    xpassed: uniq(xpassed),
    skipped: [],
    skippedCount,
    deselectedCount,
  };
}

// ── vitest JSON reporter ────────────────────────────────────────────

const VITEST_SKIPPED = new Set(["skipped", "pending", "todo", "disabled"]);
// jest's assertion statuses that mean "did not run": test.skip is "pending", test.todo is "todo".
const JEST_SKIPPED = new Set(["skipped", "pending", "todo", "disabled"]);

/**
 * Parse a vitest JSON report (its text, or an already-parsed object). Ids are
 * `rel/path > describe > title` with empty ancestor titles dropped; a failed file with no
 * assertion results (a load failure) is a file-level failing id.
 */
export function parseVitestJsonReport(report, projectRoot) {
  return parseJsonTestReport(report, projectRoot, { runner: "vitest", source: "vitest_json", skippedStatuses: VITEST_SKIPPED });
}

/**
 * Parse a jest `--json` report (backlog.feat.jest-first-class-runner). Same shape and id form as
 * vitest's (`rel/path > describe > title`; a file that failed to load is a file-level failing id),
 * labelled runner "jest". A report jest marks interrupted, or whose numTotalTests differs from the
 * assertions it lists, is incomplete and unavailable: never a pass.
 */
export function parseJestJsonReport(report, projectRoot) {
  return parseJsonTestReport(report, projectRoot, { runner: "jest", source: "jest_json", skippedStatuses: JEST_SKIPPED, checkComplete: true });
}

/** The shared vitest/jest JSON reader. */
function parseJsonTestReport(report, projectRoot, { runner, source, skippedStatuses, checkComplete = false }) {
  if (report === null || report === undefined || report === "") return { ...UNAVAILABLE("report_missing"), runner };
  let data = report;
  if (typeof report === "string") {
    try { data = JSON.parse(report); } catch { return { ...UNAVAILABLE("report_unparseable"), runner }; }
  }
  if (!data || !Array.isArray(data.testResults)) return { ...UNAVAILABLE("report_malformed"), runner };
  if (checkComplete && data.wasInterrupted === true) return { ...UNAVAILABLE("report_incomplete"), runner };

  const passed = [];
  const failed = [];
  const skipped = [];
  // backlog.fix.exec-test-requirements-coverage-gate: the RAW per-test observations, one per
  // assertion and never de-duplicated, so requirement resolution can count two tests that share
  // one full id as ambiguous (the uniq'd lists below collapse them into one entry).
  const assertionsRaw = [];
  for (const file of data.testResults) {
    if (!file || typeof file.name !== "string") return { ...UNAVAILABLE("report_malformed"), runner };
    const rel = (path.isAbsolute(file.name) && projectRoot ? path.relative(projectRoot, file.name) : file.name).split(path.sep).join("/");
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    if (assertions.length === 0) {
      if (file.status === "failed") {
        failed.push(rel);
        assertionsRaw.push({ id: rel, status: "failed" });
      }
      continue;
    }
    for (const a of assertions) {
      const id = [rel, ...(Array.isArray(a.ancestorTitles) ? a.ancestorTitles : []), a.title].filter((t) => typeof t === "string" && t !== "").join(" > ");
      if (a.status === "passed") passed.push(id);
      else if (a.status === "failed") failed.push(id);
      else if (skippedStatuses.has(a.status)) skipped.push(id);
      else return { ...UNAVAILABLE("unrecognized_status"), runner };
      assertionsRaw.push({ id, status: a.status });
    }
  }
  if (checkComplete && typeof data.numTotalTests === "number") {
    const listed = data.testResults.reduce((n, f) => n + (Array.isArray(f.assertionResults) ? f.assertionResults.length : 0), 0);
    if (listed !== data.numTotalTests) return { ...UNAVAILABLE("report_incomplete"), runner };
  }
  const failing = uniq(failed);
  return {
    available: true,
    runner,
    source,
    passed: uniq(passed).filter((id) => !failing.includes(id)),
    failed: failing,
    error: [],
    failing,
    xfailed: [],
    xpassed: [],
    skipped: uniq(skipped).filter((id) => !failing.includes(id)),
    skippedCount: skipped.length,
    deselectedCount: 0,
    assertions: assertionsRaw,
  };
}

// ── Declared-red evaluation ─────────────────────────────────────────

const failingOf = (results) => uniq([...(results.failing || []), ...(results.failed || []), ...(results.error || [])]);

/** The file-part checks every entry must pass before anything is observed. */
export function invalidDeclaredFiles({ entries, testFiles, existingTestFiles }) {
  const invalid = [];
  for (const entry of entries) {
    const { file } = parseDeclaredEntry(entry);
    if (!(testFiles || []).includes(file)) invalid.push({ entry, why: "not_in_testFiles" });
    else if (!(existingTestFiles || []).includes(file)) invalid.push({ entry, why: "file_absent" });
  }
  return invalid;
}

/** Why a pytest id is in no observed set: the -rA skip lines carry no node id. */
function notObservedCause(results) {
  if (results.runner !== "pytest") return "not_in_results";
  if (results.skippedCount > 0) return "pytest_skip_unattributable";
  if (results.deselectedCount > 0) return "deselected_or_absent";
  return "not_in_results";
}

/**
 * Pre-apply proof. Proceeds iff every failing id is declared (or inside a declared file) and every
 * per-test declaration is observed. Refusal order follows the note: file validation, then the
 * subset rule, then existence; each refusal still carries the other lists when non-empty.
 *
 * @returns {{ ok: true, observedFailing, stale }
 *          | { ok: false, reason, invalidDeclarations?, undeclaredFailing?, observedFailing?, stale? }}
 */
export function evaluateDeclaredRed({ entries, testFiles, existingTestFiles, results }) {
  const fileInvalid = invalidDeclaredFiles({ entries, testFiles, existingTestFiles });
  if (fileInvalid.length > 0) return { ok: false, reason: "baseline_red_declaration_invalid", invalidDeclarations: fileInvalid };
  if (!results?.available) {
    return { ok: false, reason: "baseline_red_results_unavailable", runner: results?.runner || null, resultsUnavailableReason: results?.reason || null };
  }

  const parsed = entries.map((entry) => ({ entry, ...parseDeclaredEntry(entry) }));
  const failing = failingOf(results);
  const declaredIds = new Set(parsed.filter((p) => p.testId).map((p) => p.testId));
  const declaredFiles = new Set(parsed.filter((p) => !p.testId).map((p) => p.file));
  const inDeclaredFile = (id) => declaredFiles.has(parseDeclaredEntry(id).file);

  const undeclaredFailing = failing.filter((id) => !declaredIds.has(id) && !inDeclaredFile(id));
  const stale = [];
  const invalid = [];
  for (const p of parsed) {
    if (!p.testId) {
      if (!failing.some((id) => parseDeclaredEntry(id).file === p.file)) stale.push(p.entry);
      continue;
    }
    if (failing.includes(p.testId)) continue;
    if (results.xfailed?.includes(p.testId)) { invalid.push({ entry: p.entry, why: "outcome_not_declarable", outcome: "xfailed" }); continue; }
    if (results.xpassed?.includes(p.testId)) { invalid.push({ entry: p.entry, why: "outcome_not_declarable", outcome: "xpassed" }); continue; }
    if (results.passed?.includes(p.testId)) { stale.push(p.entry); continue; }
    // Only an adapter that reports skips per id (vitest JSON) can make a skipped id stale.
    if (results.skipped?.includes(p.testId)) { stale.push(p.entry); continue; }
    invalid.push({ entry: p.entry, why: "id_not_observed", cause: notObservedCause(results) });
  }

  const extra = {
    observedFailing: failing,
    stale,
    ...(invalid.length > 0 ? { invalidDeclarations: invalid } : {}),
    ...(undeclaredFailing.length > 0 ? { undeclaredFailing } : {}),
  };
  if (undeclaredFailing.length > 0) return { ok: false, reason: "baseline_failed", ...extra };
  if (invalid.length > 0) return { ok: false, reason: "baseline_red_declaration_invalid", ...extra };
  return { ok: true, observedFailing: failing, stale };
}

/** Post-apply: every per-test declared id must be observed passed and not failing. */
export function evaluateDeclaredPostApply({ entries, results, verificationSkipped }) {
  const declared = Array.isArray(entries) ? entries : [];
  if (verificationSkipped) {
    return { declaredPassed: [], declaredNotPassing: declared.map((id) => ({ id, outcome: "verification_skipped" })) };
  }
  const perTest = declared.filter((e) => parseDeclaredEntry(e).testId);
  if (!results?.available) {
    return { declaredPassed: [], declaredNotPassing: perTest.map((id) => ({ id, outcome: "results_unavailable" })) };
  }
  const failing = failingOf(results);
  const declaredPassed = [];
  const declaredNotPassing = [];
  for (const id of perTest) {
    if (failing.includes(id)) declaredNotPassing.push({ id, outcome: results.error?.includes(id) ? "error" : "failed" });
    else if (results.xfailed?.includes(id)) declaredNotPassing.push({ id, outcome: "xfailed" });
    else if (results.xpassed?.includes(id)) declaredNotPassing.push({ id, outcome: "xpassed" });
    else if (results.passed?.includes(id)) declaredPassed.push(id);
    else if (results.skipped?.includes(id)) declaredNotPassing.push({ id, outcome: "skipped" });
    else declaredNotPassing.push({ id, outcome: "not_observed", cause: notObservedCause(results) });
  }
  return { declaredPassed, declaredNotPassing };
}

// ── Test-requirement coverage (backlog.fix.exec-test-requirements-coverage-gate) ──────────────
//
// A story's testRequirements are covered only by tests OBSERVED passing in exec's own post-apply
// run. The plan's requirementCoverage map ([{ index, testFile, path }]) is a CLAIM; these helpers
// check it against the per-test results the collector produced. Pure: no spawning, no file I/O.
// Verdicts from the exec QA agent or a reviewer are never an input to the decision.

/** The literal prefix marking a process (constraint / regression) requirement. */
export const PROCESS_REQUIREMENT_PREFIX = "[process] ";

/** The policy source a waiver record names (equal to requirement-coverage-policy.mjs's constant). */
const UNVERIFIED_POLICY_SOURCE = ".rks/project.json#testRequirementCoverage.acceptUnverified";

/** True only for a string that begins with the literal "[process] " prefix (case and space exact). */
export function isProcessRequirement(text) {
  return typeof text === "string" && text.startsWith(PROCESS_REQUIREMENT_PREFIX);
}

/** sha256 hex of JSON.stringify(testRequirements) — the record's staleness key. */
export function computeRequirementsDigest(testRequirements) {
  return createHash("sha256").update(JSON.stringify(testRequirements)).digest("hex");
}

const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

/** A map entry is usable only when it names an integer index and non-empty testFile and path. */
function isUsableMapEntry(entry) {
  return Boolean(entry) && typeof entry === "object" && Number.isInteger(entry.index)
    && isNonEmptyString(entry.testFile) && isNonEmptyString(entry.path);
}

/** The usable map entries for one requirement index, in map order. */
function mapEntriesFor(requirementCoverage, index) {
  return (Array.isArray(requirementCoverage) ? requirementCoverage : []).filter((e) => isUsableMapEntry(e) && e.index === index);
}

/**
 * Is the map complete for these requirements? Complete when every non-process index has at least
 * one entry with a non-empty testFile and path. One index may appear more than once; process
 * indices need no entry. Returns { complete, missingIndices }.
 */
export function isRequirementCoverageComplete(testRequirements, requirementCoverage) {
  const reqs = Array.isArray(testRequirements) ? testRequirements : [];
  const missingIndices = [];
  reqs.forEach((text, index) => {
    if (isProcessRequirement(text)) return;
    if (mapEntriesFor(requirementCoverage, index).length === 0) missingIndices.push(index);
  });
  return { complete: Array.isArray(requirementCoverage) && missingIndices.length === 0, missingIndices };
}

/**
 * The per-test observations a result set carries. The vitest adapter supplies the RAW assertion
 * list (`assertions`, never de-duplicated); otherwise one observation per id is derived from the
 * outcome lists (failing wins over xfailed/xpassed, which win over passed, then skipped).
 */
function observationsOf(results) {
  if (Array.isArray(results?.assertions)) {
    return results.assertions.filter((a) => a && typeof a.id === "string").map((a) => ({ id: a.id, status: a.status }));
  }
  const seen = new Set();
  const out = [];
  const add = (ids, status) => {
    for (const id of ids || []) {
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, status });
    }
  };
  add(failingOf(results), "failed");
  add(results?.xfailed, "xfailed");
  add(results?.xpassed, "xpassed");
  add(results?.passed, "passed");
  add(results?.skipped, "skipped");
  return out;
}

/**
 * Does an observed full id match a map entry? pytest: the node id must equal
 * testFile + "::" + path segments joined by "::". vitest (and any non-pytest runner): the file
 * part (before the first " > ") must equal testFile, and the remainder must equal path or end
 * with " > " + path — so matching happens only on a " > " boundary and only inside the mapped file.
 */
export function observedIdMatchesEntry(id, entry, runner) {
  if (typeof id !== "string" || !isUsableMapEntry(entry)) return false;
  if (runner === "pytest") return id === `${entry.testFile}::${entry.path.split(" > ").join("::")}`;
  const cut = id.indexOf(" > ");
  if (cut === -1) return false;
  if (id.slice(0, cut) !== entry.testFile) return false;
  const rest = id.slice(cut + 3);
  return rest === entry.path || rest.endsWith(` > ${entry.path}`);
}

/** Resolve one map entry: exactly one observed candidate, and it passed, covers it. */
function resolveMapEntry(entry, observations, runner) {
  const candidates = observations.filter((o) => observedIdMatchesEntry(o.id, entry, runner));
  if (candidates.length === 0) return { covered: false, cause: "not_observed" };
  if (candidates.length > 1) return { covered: false, cause: "ambiguous" };
  const [only] = candidates;
  if (only.status === "passed") return { covered: true, observedId: only.id, observedStatus: only.status };
  if (VITEST_SKIPPED.has(only.status)) return { covered: false, cause: "skipped" };
  return { covered: false, cause: "failed" };
}

const processEntry = (index) => ({ index, kind: "process", coverage: "process" });

/**
 * Evaluate a story's testRequirements against exec's post-apply per-test results.
 *
 * Inputs: testRequirements (verbatim strings), requirementCoverage (the ORIGINAL plan's map),
 * results (lastVerification.testResults), verificationSkipped (+ optional verificationSkipReason),
 * and policy (resolveUnverifiedCoveragePolicy's result, consulted by the caller ONLY when results
 * are unavailable). Any other key (an exec QA agent or reviewer verdict) is ignored by design.
 *
 * Returns one of:
 *   { ok: true,  outcome: "covered",    verification: "observed",   adapter, entries }
 *   { ok: true,  outcome: "unverified", verification: "unverified", adapter, unverified, entries }
 *   { ok: false, outcome: "uncovered",    status: "test_requirements_uncovered",    adapter, uncoveredRequirements }
 *   { ok: false, outcome: "unverifiable", status: "test_requirements_unverifiable", adapter, reason, ... }
 * `entries` are the record's per-requirement entries (one per requirement, in index order).
 */
export function evaluateRequirementCoverage({ testRequirements, requirementCoverage, results, verificationSkipped = false, verificationSkipReason = null, policy = null } = {}) {
  const reqs = Array.isArray(testRequirements) ? testRequirements : [];
  const testIndices = reqs.map((t, i) => (isProcessRequirement(t) ? null : i)).filter((i) => i !== null);
  const adapter = results?.runner ?? null;

  // A story whose requirements are all process requirements needs no observation at all.
  if (testIndices.length === 0) {
    return { ok: true, outcome: "covered", verification: "observed", adapter, entries: reqs.map((_, i) => processEntry(i)) };
  }

  // Results were never attempted: never waivable.
  if (verificationSkipped) {
    return {
      ok: false, outcome: "unverifiable", status: "test_requirements_unverifiable",
      reason: verificationSkipReason || "verification_skipped", adapter,
    };
  }

  const unmapped = () => testIndices
    .filter((i) => mapEntriesFor(requirementCoverage, i).length === 0)
    .map((i) => ({ index: i, text: reqs[i], cause: "unmapped" }));

  if (!results?.available) {
    const unavailableReason = results?.reason || "results_missing";
    if (policy?.acceptUnverified === true) {
      // The waiver covers unobservable results ONLY; the map is still required.
      const missing = unmapped();
      if (missing.length > 0) {
        return { ok: false, outcome: "uncovered", status: "test_requirements_uncovered", adapter, uncoveredRequirements: missing };
      }
      const entries = reqs.map((text, i) => {
        if (isProcessRequirement(text)) return processEntry(i);
        const [first] = mapEntriesFor(requirementCoverage, i);
        return { index: i, kind: "test", coverage: "unverified", testFile: first.testFile, path: first.path, observedId: null, observedStatus: null };
      });
      return {
        ok: true, outcome: "unverified", verification: "unverified", adapter,
        unverified: { reason: unavailableReason, adapter, policySource: policy.source || UNVERIFIED_POLICY_SOURCE },
        entries,
      };
    }
    return {
      ok: false, outcome: "unverifiable", status: "test_requirements_unverifiable",
      reason: unavailableReason, adapter,
      ...(policy ? { policyReason: policy.reason ?? null } : {}),
      ...(policy?.misconfigured ? { field: policy.field, detail: policy.detail } : (policy?.detail ? { policyDetail: policy.detail } : {})),
    };
  }

  const observations = observationsOf(results);
  const uncoveredRequirements = [];
  const entries = [];
  reqs.forEach((text, index) => {
    if (isProcessRequirement(text)) { entries.push(processEntry(index)); return; }
    const mapped = mapEntriesFor(requirementCoverage, index);
    if (mapped.length === 0) { uncoveredRequirements.push({ index, text, cause: "unmapped" }); return; }
    // Every map entry for the index must be covered (a requirement mapped to two tests needs both).
    const resolved = mapped.map((entry) => ({ entry, ...resolveMapEntry(entry, observations, results.runner) }));
    const firstMiss = resolved.find((r) => !r.covered);
    if (firstMiss) { uncoveredRequirements.push({ index, text, cause: firstMiss.cause }); return; }
    const [first] = resolved;
    entries.push({
      index, kind: "test", coverage: "covered",
      testFile: first.entry.testFile, path: first.entry.path,
      observedId: first.observedId, observedStatus: first.observedStatus,
      ...(resolved.length > 1 ? { tests: resolved.map((r) => ({ testFile: r.entry.testFile, path: r.entry.path, observedId: r.observedId, observedStatus: r.observedStatus })) } : {}),
    });
  });
  if (uncoveredRequirements.length > 0) {
    return { ok: false, outcome: "uncovered", status: "test_requirements_uncovered", adapter, uncoveredRequirements };
  }
  return { ok: true, outcome: "covered", verification: "observed", adapter, entries };
}

/**
 * Build the requirementCoverageRecord for a passing evaluation. Returns null (NO record) when
 * the commit sha is not a non-empty string (Decision 11: no commit, no record; a top-level null
 * would be dropped by the frontmatter writer) or the evaluation did not pass. Every top-level key
 * is non-null; `unverified` is present only on the waiver path.
 */
export function buildRequirementCoverageRecord({ evaluation, testRequirements, runId, commit, recordedAt } = {}) {
  if (!isNonEmptyString(commit)) return null;
  if (!evaluation || evaluation.ok !== true || !Array.isArray(evaluation.entries)) return null;
  return {
    runId: isNonEmptyString(runId) ? runId : String(runId ?? ""),
    commit,
    recordedAt: isNonEmptyString(recordedAt) ? recordedAt : new Date().toISOString(),
    requirementsDigest: computeRequirementsDigest(testRequirements),
    verification: evaluation.verification === "unverified" ? "unverified" : "observed",
    ...(evaluation.verification === "unverified" ? { unverified: { ...evaluation.unverified } } : {}),
    requirements: evaluation.entries.map((e) => ({ ...e })),
  };
}

/** Prefix a labelled declared-not-passing block onto test output; unchanged for an empty list. */
export function formatDeclaredNotPassing(declaredNotPassing, output) {
  if (!Array.isArray(declaredNotPassing) || declaredNotPassing.length === 0) return output;
  const rows = declaredNotPassing.map((d) => `  - ${d.id}: ${d.outcome}${d.cause ? ` (${d.cause})` : ""}`);
  return [
    "[rks.exec] baselineRedTests: declared tests NOT observed passing after apply (each must be observed passed):",
    ...rows,
    "",
    output || "",
  ].join("\n");
}
