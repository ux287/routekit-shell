import fs from "fs";
import path from "path";
import yaml from "js-yaml";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { recordExecOwnWrite } from "./backup.mjs";
import { spawnManaged, ALL_EXIT_CODES } from "../../../../scripts/lib/spawn-managed.mjs";
import { scanShellWords } from "../../../hooks/lib/shell-words.mjs";
import { UNAVAILABLE, parsePytestCounts } from "./test-results.mjs";
import { adapterFor, normalizeResult, runnerIdOf, JUNIT, resolveJunitReport, snapshotJunitReport } from "../test-runners/index.mjs";
import { isProtectedPath } from "../server/project.mjs";
import { detectTestRunners, loadRunnerSigns, RKS_SEEDED_FILES } from "../shared/test-runner-detection.mjs";

/**
 * Detect test runner based on package.json scripts and dependencies.
 * Returns { cmd, args } or null if no test runner detected.
 */
export function detectTestRunner(projectRoot) {
  const pkgPath = path.join(projectRoot, "package.json");
  if (!fs.existsSync(pkgPath)) return null;

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

    // Prefer explicit test:unit script
    if (pkg.scripts?.["test:unit"]) return { cmd: "npm", args: ["run", "test:unit"] };
    // Fall back to test script
    if (pkg.scripts?.test) return { cmd: "npm", args: ["test"] };
    // Detect vitest
    if (pkg.devDependencies?.vitest) return { cmd: "npx", args: ["vitest", "run"] };
    // Detect jest
    if (pkg.devDependencies?.jest) return { cmd: "npx", args: ["jest"] };

    return null;
  } catch {
    return null;
  }
}

/**
 * Run project tests and return results.
 * Returns { passed, skipped, reason?, output?, summary?, testsSkipped? }
 */
/**
 * Strip ANSI escape sequences from captured test output.
 *
 * backlog.feat.per-project-test-command: once a project declares its own testCommand,
 * that runner's own config becomes live — pytest.ini `addopts` with `--color=yes`, for
 * instance — and the escapes land in everything downstream of the single `output` string
 * below: the returned result, .rks/test-runner-full-output.txt, the debug JSON preview,
 * stderr, and exec.mjs's test log and parseTestCounts.
 *
 * Two alternations, deliberately. The OSC arm (window-title sequences, terminated by BEL
 * or ESC-backslash) is separate because the CSI arm cannot be widened to admit `]` without
 * over-matching. git-release.mjs carries a CSI-only ANSI_REGEX; it is module-local and not
 * exported, and sharing it would drag the release path into this story's blast radius, so
 * the pattern is duplicated rather than extracted.
 */
const ANSI_PATTERN = new RegExp(
  [
    // OSC: ESC ] ... ( BEL | ESC \ )
    "[\\u001b\\u009b]\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
    // CSI: ESC [ ... final byte
    "[\\u001b\\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]",
  ].join("|"),
  "g",
);

export function stripAnsi(text) {
  return typeof text === "string" ? text.replace(ANSI_PATTERN, "") : "";
}

/**
 * Resolve a project-declared test command from .rks/project.json.
 *
 * Returns { cmd, args } or null. NEVER throws, and warns at most once.
 *
 * Absence is not a new code path — a missing file, an unreadable container, a missing key
 * and an explicit null all return null silently, and the caller then behaves exactly as it
 * did before this function existed. Only a PRESENT but malformed value warns.
 *
 * argv array only, never a string. spawnSync below is called without `shell`, so a string
 * form would be looked up as a literal filename; supporting one would need either a
 * splitter (quoting bugs) or shell: true (injection, from a child project's config file).
 *
 * The read, the parse and the field access share ONE try/catch: guarding only the parse
 * would leave the field access exposed when JSON.parse returns null for the literal "null".
 */
export function resolveTestCommand(projectRoot) {
  let raw;
  try {
    const configPath = path.join(projectRoot, ".rks", "project.json");
    if (!fs.existsSync(configPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    raw = parsed.testCommand;
  } catch (err) {
    console.error(
      `[rks.exec] runProjectTests - could not read testCommand from .rks/project.json ` +
        `(${err && err.message ? err.message : String(err)}); using the default runner`,
    );
    return null;
  }

  if (raw === undefined || raw === null) return null;

  const refuse = (why) => {
    console.error(
      `[rks.exec] runProjectTests - ignoring malformed testCommand in .rks/project.json ` +
        `(${why}); using the default runner`,
    );
    return null;
  };

  if (typeof raw !== "object" || Array.isArray(raw)) {
    return refuse("expected an object with a cmd string");
  }
  if (typeof raw.cmd !== "string" || raw.cmd.trim() === "") {
    return refuse("cmd must be a non-empty string");
  }
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== "string")) {
      return refuse("args must be an array of strings");
    }
  }

  return { cmd: raw.cmd, args: Array.isArray(raw.args) ? [...raw.args] : [] };
}

/**
 * The JUnit report-path setting, `testResults.junitReport` in .rks/project.json
 * (backlog.feat.junit-xml-test-results). Returns `{ value }` when the key is set (the value is
 * NOT validated here: resolveJunitReport refuses an invalid one), or null when the setting is
 * absent: a missing or unreadable project.json, a non-object `testResults`, or a missing/null key.
 * Never throws.
 */
export function resolveJunitReportSetting(projectRoot) {
  try {
    const configPath = path.join(projectRoot, ".rks", "project.json");
    if (!fs.existsSync(configPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const tr = parsed.testResults;
    if (!tr || typeof tr !== "object" || Array.isArray(tr)) return null;
    const value = tr.junitReport;
    if (value === undefined || value === null) return null;
    return { value };
  } catch {
    return null;
  }
}

/**
 * The vitest config tiers a scoped built-in run can route a test path to
 * (backlog.fix.exec-scoped-tests-integration-config-routing).
 *
 * Kept consistent with the configs' own include globs, not a second divergent list:
 * - vitest.config.unit.mjs includes `tests/unit/**`, `tests/*.test.*` and `tests/*.spec.*`;
 *   it is the default for every path that is not integration-tier (unchanged argv).
 * - vitest.config.mock.mjs includes `tests/integration/**\/*.test.*` and `.spec.*`. A path under
 *   INTEGRATION_PREFIX runs under it ONLY when `<projectRoot>/vitest.config.mock.mjs` exists —
 *   child projects get no mock config from templates/, and their unit shim already includes
 *   `tests/**\/*.test.*`, so for them every path keeps the unit argv.
 */
const UNIT_CONFIG = "vitest.config.unit.mjs";
const MOCK_CONFIG = "vitest.config.mock.mjs";
const INTEGRATION_PREFIX = "tests/integration/";
// backlog.fix.ship-gate-scoped-run-observes-every-path: used only under runProjectTests' routeAllTiers.
const E2E_CONFIG = "vitest.config.e2e.mjs";
const WORKFLOW_CONFIG = "vitest.config.workflow.mjs";
const E2E_PREFIX = "tests/e2e/";

/**
 * Whether a scoped built-in vitest run would actually EXECUTE relPath
 * (backlog.fix.offrail-review-runs-process-requirement-witnesses): true only when the config
 * runProjectTests routes the path to BY DEFAULT (no routeAllTiers) selects it. Only runFullSuiteGate
 * passes routeAllTiers, and the gate does not call this predicate, so the e2e and workflow tiers are
 * deliberately not reflected here (backlog.fix.ship-gate-scoped-run-observes-every-path: the off-rail
 * review keeps today's routing). Mirrors the include/exclude globs above, not a
 * second divergent list:
 * - with <projectRoot>/vitest.config.mock.mjs: a tests/integration/ path is runnable iff it is a
 *   .test./.spec. file and not a .workflow.test. file (mock config :22-26); any other path is
 *   runnable iff it is under tests/unit/ or is a direct child of tests/ (unit config :14-17);
 * - without it (child projects; their unit config includes tests/**\/*.test.* and .spec.*): any
 *   .test./.spec. path under tests/.
 * Never throws: false for a non-string or on any error.
 */
export function isScopedRunnableTestPath(projectRoot, relPath) {
  try {
    if (typeof relPath !== "string" || relPath.trim() === "") return false;
    const p = normalizeTestPath(relPath.trim());
    if (p.startsWith("/") || p.split("/").includes("..")) return false;
    if (!/\.(?:test|spec)\.[^/]+$/.test(p)) return false;
    if (!p.startsWith("tests/")) return false;
    const hasMock = typeof projectRoot === "string" && projectRoot !== "" && fs.existsSync(path.join(projectRoot, MOCK_CONFIG));
    if (!hasMock) return true;
    if (p.startsWith(INTEGRATION_PREFIX)) return !/\.workflow\.test\./.test(p);
    if (p.startsWith("tests/unit/")) return true;
    return !p.slice("tests/".length).includes("/");
  } catch {
    return false;
  }
}

/**
 * Why the ship's full-suite gate could NOT observe relPath, or null when it can or when this layout's
 * routing is not known here (backlog.fix.unobservable-test-file-refused-before-build).
 * runFullSuiteGate partitions with routeAllTiers (partitionByConfig below), and a path no selected
 * config includes has no node id in the run's report, so the gate blocks with
 * full_suite_gate_path_unobserved. Mirrors partitionByConfig and the configs' include globs, reusing
 * isScopedRunnableTestPath for the unit and mock tiers rather than a second divergent list:
 * - an empty, non-string or absolute path, or one with a ".." segment: "invalid_path", in every layout
 *   (checked before the layout, so a malformed entry is never passed as "no judgement");
 * - without <projectRoot>/vitest.config.mock.mjs (child projects, whose unit shim and test runner
 *   this module does not inspect): null for any other path, no judgement; the ship gate still decides;
 * - not a .test./.spec. file: "not_a_test_file";
 * - a tests/integration/ *.workflow.test.* path: "workflow_config_absent" unless
 *   vitest.config.workflow.mjs exists;
 * - a tests/e2e/ path: "e2e_config_absent" unless vitest.config.e2e.mjs exists;
 * - any other path isScopedRunnableTestPath rejects: "outside_every_tier".
 * Never throws: "check_failed" on any error or a missing projectRoot, so a caller that refuses on a
 * non-null value fails closed.
 */
export function unobservableTestPathReason(projectRoot, relPath) {
  try {
    if (typeof projectRoot !== "string" || projectRoot === "") return "check_failed";
    if (typeof relPath !== "string" || relPath.trim() === "") return "invalid_path";
    const p = normalizeTestPath(relPath.trim());
    if (p === "" || path.isAbsolute(p) || p.startsWith("/") || p.split("/").includes("..")) return "invalid_path";
    if (!fs.existsSync(path.join(projectRoot, MOCK_CONFIG))) return null;
    if (!/\.(?:test|spec)\.[^/]+$/.test(p)) return "not_a_test_file";
    if (p.startsWith(INTEGRATION_PREFIX) && /\.workflow\.test\./.test(p)) {
      return fs.existsSync(path.join(projectRoot, WORKFLOW_CONFIG)) ? null : "workflow_config_absent";
    }
    if (p.startsWith(E2E_PREFIX)) {
      return fs.existsSync(path.join(projectRoot, E2E_CONFIG)) ? null : "e2e_config_absent";
    }
    return isScopedRunnableTestPath(projectRoot, p) ? null : "outside_every_tier";
  } catch {
    return "check_failed";
  }
}

// Each runner's zero-selection message lives in its adapter under ../test-runners/
// (backlog.feat.test-runner-adapters): vitest's in vitest.mjs (also applied by exit-code-only.mjs),
// jest's in jest.mjs; pytest has none (its empty run is the proven-empty rule in spawnTestRun).

/** The per-test outcome keys that prove a test EXECUTED (skipped/todo is not execution). */
const EXECUTED_KEYS = ["passed", "failed", "failing", "error", "xfailed", "xpassed"];

const normalizeTestPath = (p) => String(p).replace(/\\/g, "/").replace(/^(\.\/)+/, "");

/**
 * Whether an AVAILABLE per-test report shows executed tests for the run's scope
 * (backlog.fix.full-suite-gate-false-no-tests-found). With testPaths, every path must have at
 * least one executed node id equal to it or beginning with it plus " > "; with no testPaths
 * (a whole-suite run), at least one executed node id. An unavailable or missing report, an
 * empty report and a skipped-only report all return false.
 *
 * The zero-selection text in captured output is not evidence on its own: a test that exercises
 * no-tests detection logs that text (spawnTestRun's own console.error of a child's output, a
 * fixture string), and the runner prints a test's stderr into the run's output. A report this
 * run wrote that lists executed tests is the run's observed selection, so it decides.
 */
export function reportShowsExecutedTests(testResults, testPaths = []) {
  if (!testResults || typeof testResults !== "object" || testResults.available !== true) return false;
  const executed = EXECUTED_KEYS.flatMap((k) => (Array.isArray(testResults[k]) ? testResults[k] : []))
    .filter((id) => typeof id === "string" && id !== "");
  if (executed.length === 0) return false;
  const paths = (Array.isArray(testPaths) ? testPaths : []).filter((p) => typeof p === "string" && p.trim() !== "");
  if (paths.length === 0) return true;
  // The vitest/jest collectors emit project-relative ids (parseJsonTestReport relativizes absolute
  // file names against projectRoot). A file path matches an id equal to it or beginning with it plus
  // " > "; a directory path matches an id beneath it (path plus "/"). A glob matches nothing here,
  // which fails safe: the no-tests verdict stands.
  return paths.map(normalizeTestPath).every((p) => {
    const dir = `${p.replace(/\/+$/, "")}/`;
    return executed.some((id) => id === p || id.startsWith(`${p} > `) || id.startsWith(dir));
  });
}

/**
 * The command for each supported runner when no package script applies
 * (backlog.feat.exec-use-detected-test-runner). Named test files are appended for jest and pytest;
 * vitest with named test files keeps the built-in vitest-runner branch below.
 */
const DETECTED_RUNNER_COMMANDS = Object.freeze({
  vitest: Object.freeze({ cmd: "npx", args: ["vitest", "run"] }),
  jest: Object.freeze({ cmd: "npx", args: ["jest"] }),
  pytest: Object.freeze({ cmd: "pytest", args: [] }),
});

/** Python manifests the detection module reads (test-runner-detection.mjs MANIFESTS); they name the ecosystem. */
const PYTHON_MANIFESTS = Object.freeze(["pyproject.toml", "setup.cfg", "requirements.txt", "requirements-dev.txt"]);

/**
 * The root folder's ("." only) detection result. A detection failure is reported as broken, never thrown.
 * test-runner-signs.json is named only when loadRunnerSigns itself throws; any other detection error is
 * reported with no file name (file: null), because no file was observed to fail. Both cases are logged.
 */
function detectRootRunner(projectRoot) {
  let signs;
  try {
    signs = loadRunnerSigns();
  } catch (err) {
    const reason = err?.message || String(err);
    console.error(`[rks.exec] runProjectTests - test-runner-signs.json could not be read, test runner detection failed: ${reason}`);
    return { folder: ".", outcome: "broken", runners: [], problems: [{ file: "test-runner-signs.json", reason }] };
  }
  try {
    const result = detectTestRunners(projectRoot, { signs, maxDepth: 0, rksVersion: null });
    const folder = result.folders.find((f) => f.folder === ".") || { folder: ".", outcome: "none", runners: [], problems: [] };
    // The loaded signs ride along (not enumerable, so the folder record is unchanged) for defaultRunnerOffer.
    return Object.defineProperty({ ...folder }, "signs", { value: signs, enumerable: false });
  } catch (err) {
    const reason = err?.message || String(err);
    console.error(`[rks.exec] runProjectTests - test runner detection failed: ${reason}`);
    return { folder: ".", outcome: "broken", runners: [], problems: [{ file: null, reason }] };
  }
}

/**
 * rks's stated default runner for the root's ecosystem, derived from test-runner-signs.json: the first
 * supported runner with an npm package (JavaScript) or a Python package (Python). A default, never a
 * claim of fit. Returns { offer } or { offer: null, why }.
 */
function defaultRunnerOffer(projectRoot, loadedSigns = null) {
  const has = (f) => { try { return fs.existsSync(path.join(projectRoot, f)); } catch { return false; } };
  const js = has("package.json");
  const py = PYTHON_MANIFESTS.filter(has);
  if (js && py.length > 0) return { offer: null, why: `both package.json and ${py.join(", ")} were found, so no default runner is named` };
  if (!js && py.length === 0) return { offer: null, why: "no package.json or Python manifest was found, so no default runner is named" };
  let signs = Array.isArray(loadedSigns) ? loadedSigns : null;
  if (!signs) try { signs = loadRunnerSigns(); } catch (err) { return { offer: null, why: `the runner list could not be read (${err?.message || String(err)})` }; }
  const ecosystem = js ? "javascript" : "python";
  const field = js ? "packages" : "pythonPackages";
  const r = signs.find((x) => x && x.supported === true && Array.isArray(x[field]) && x[field].length > 0);
  if (!r) return { offer: null, why: `no supported runner for ${ecosystem} is listed` };
  const install = js ? `npm install --save-dev ${r[field][0]}` : `pip install ${r[field][0]}`;
  const label = js ? "JavaScript" : "Python";
  return {
    offer: {
      runner: r.name,
      ecosystem,
      install,
      isDefault: true,
      text: `${r.name} is rks's default test runner for ${label} projects. It is a default, not a finding that it fits this project. Nothing was installed. To set it up: ${install}`,
    },
  };
}

/**
 * Exec's runner choice (decision 3, 2026-12-06). Exactly one supported runner, beside any number of
 * unsupported ones, is chosen. With no supported runner and no broken input, a vitest config rks seeded
 * (RKS_SEEDED_FILES) is vitest (decision 6); detectTestRunners and its doctor/preflight output are
 * unchanged, and the seeded files are still never a detection sign. Every other case chooses nothing and
 * says why; the caller then runs exactly the command that ran before this story.
 * Returns { name, seeded } or { name: null, why }.
 */
function chooseRunner(projectRoot, detected) {
  const runners = Array.isArray(detected.runners) ? detected.runners : [];
  const names = runners.map((r) => r.name);
  if (detected.outcome === "broken") {
    const why = (detected.problems || [])
      .map((p) => (p.file ? `${p.file} could not be read (${p.reason})` : `test runner detection failed (${p.reason})`))
      .join("; ");
    return { name: null, why: why + (names.length > 0 ? `; also found: ${names.join(", ")}` : "") };
  }
  const supported = runners.filter((r) => r.supported === true).map((r) => r.name);
  if (supported.length === 1) {
    return Object.prototype.hasOwnProperty.call(DETECTED_RUNNER_COMMANDS, supported[0])
      ? { name: supported[0], seeded: false }
      : { name: null, why: `${supported[0]} was found, but rks has no command for it` };
  }
  if (supported.length > 1) return { name: null, why: `several supported test runners were found (${supported.join(", ")})` };
  const seeded = RKS_SEEDED_FILES.filter((f) => { try { return fs.existsSync(path.join(projectRoot, f)); } catch { return false; } });
  if (seeded.length > 0) return { name: "vitest", seeded: true, seededFiles: seeded };
  if (names.length > 0) return { name: null, why: `only test runners rks cannot read results from were found (${names.join(", ")})` };
  return { name: null, why: "no test runner was found" };
}

/**
 * A run that started nothing. Reached only where nothing ran before this story either (no named test
 * files and no command from detectTestRunner), or in the decision-5 case. Never passed, never an offer.
 */
function notTestedResult(detected, why) {
  return {
    passed: false,
    skipped: true,
    notTested: true,
    reason: `not tested: ${why}. Set testCommand in .rks/project.json to choose a command.`,
    detection: { outcome: detected.outcome, runners: (detected.runners || []).map((r) => r.name) },
  };
}

/**
 * Split scoped testPaths into per-config partitions, in first-seen tier order.
 * routeAllTiers (backlog.fix.ship-gate-scoped-run-observes-every-path) is passed only by
 * runFullSuiteGate, the ship check: with it, a tests/e2e/ path goes to vitest.config.e2e.mjs and a
 * tests/integration/ *.workflow.test.* path to vitest.config.workflow.mjs, each only when that config
 * exists. Without it (on-rail exec, the off-rail review) routing is exactly what it was before.
 */
function partitionByConfig(projectRoot, testPaths, { routeAllTiers = false } = {}) {
  let mockExists = false;
  try { mockExists = fs.existsSync(path.join(projectRoot, MOCK_CONFIG)); } catch { mockExists = false; }
  if (!mockExists) return [{ tier: "unit", config: UNIT_CONFIG, paths: [...testPaths] }];

  const configExists = (name) => { try { return fs.existsSync(path.join(projectRoot, name)); } catch { return false; } };
  const hasE2e = routeAllTiers === true && configExists(E2E_CONFIG);
  const hasWorkflow = routeAllTiers === true && configExists(WORKFLOW_CONFIG);
  const TIER_CONFIG = { unit: UNIT_CONFIG, integration: MOCK_CONFIG, workflow: WORKFLOW_CONFIG, e2e: E2E_CONFIG };
  const norm = (p) => String(p).replace(/\\/g, "/").replace(/^\.\//, "");
  const tierOf = (p) => {
    const n = norm(p);
    if (n.startsWith(INTEGRATION_PREFIX)) return hasWorkflow && /\.workflow\.test\./.test(n) ? "workflow" : "integration";
    if (hasE2e && n.startsWith(E2E_PREFIX)) return "e2e";
    return "unit";
  };
  const partitions = [];
  for (const p of testPaths) {
    const tier = tierOf(p);
    let part = partitions.find((x) => x.tier === tier);
    if (!part) {
      part = { tier, config: TIER_CONFIG[tier], paths: [] };
      partitions.push(part);
    }
    part.paths.push(p);
  }
  return partitions;
}

/**
 * backlog.feat.offrail-command-rail: the all-tiers partition by name, so the off-rail command rail
 * routes every tier the ship check does while its own module never names the option (the pin in
 * tests/unit/command-runner-integration-config-routing.test.mjs). Same shape: [{ tier, config, paths }].
 */
export function partitionByConfigAllTiers(projectRoot, testPaths) {
  return partitionByConfig(projectRoot, testPaths, { routeAllTiers: true });
}

/** A distinct report path per partition when there is more than one: `<name>.<tier><ext>`. */
function partitionReportName(reportName, tier, partitionCount) {
  const base = reportName || "test-results.json";
  if (partitionCount <= 1) return base;
  const ext = path.extname(base);
  return `${ext ? base.slice(0, -ext.length) : base}.${tier}${ext}`;
}

/**
 * `collectTestResults: { reportDir?, reportName? }` (backlog.feat.exec-declared-red-baseline-tests)
 * asks for per-test outcomes. Only then are adapter args injected and a `testResults` record
 * returned; without it the argv and the result shape are exactly what they were before.
 *
 * A vitest "No test files found" (or jest "No tests found") outcome is reported as `noTestsFound: true` (with
 * `noTestsFoundPaths`), never `passed: true` — an unexecuted test proves nothing. Result fields
 * are additive: callers must not depend on the exact key set.
 *
 * `command: { cmd, args }` (backlog.feat.full-suite-regression-gate) is an optional argv
 * override. It wins over a declared testCommand and over both built-in branches; absent,
 * the spawned argv is unchanged. Every spawned result carries `command` — the argv actually
 * handed to spawnSync — and a merged multi-partition result carries `commands` instead.
 */
export function runProjectTests(projectRoot, options = {}) {
  const { timeout = 300000, storyMetadata = {}, testPaths = null, collectTestResults = null, command: commandOverride = null } = options;
  // backlog.fix.ship-gate-scoped-run-observes-every-path: both are passed only by runFullSuiteGate.
  // bail reaches the built-in vitest partitions only; routeAllTiers changes only partitionByConfig.
  const { bail = null, routeAllTiers = false } = options;
  const bailArgs = Number.isInteger(bail) && bail >= 0 ? ["--bail", String(bail)] : [];

  // Skip tests if story has a paired test story (testStory field is set and non-empty)
  if (storyMetadata.testStory) {
    return { passed: true, skipped: true, reason: "paired test story", testsSkipped: true };
  }

  // A project-declared command wins over BOTH built-in branches. It is checked first so a
  // Python project stops spawning vitest, and so detectTestRunner is not consulted for a
  // project that has already said what its tests are.
  const configuredTestCommand = resolveTestCommand(projectRoot);

  // Adapter args go AFTER the runner's own args (pytest's -r and --color are last-occurrence-wins)
  // and BEFORE testPaths. Empty unless collectTestResults was requested.
  const collectionFor = (runnerCmd, runnerArgs, builtin, reportName) => {
    if (!collectTestResults) return { adapter: null, reportPath: null, args: [] };
    const adapter = adapterFor(runnerCmd, runnerArgs);
    let reportPath = null;
    if (adapter.writesReport) {
      const reportDir = collectTestResults.reportDir || path.join(projectRoot, ".rks");
      reportPath = path.resolve(reportDir, reportName || collectTestResults.reportName || "test-results.json");
    }
    return { adapter, reportPath, args: adapter.collectionArgs({ builtin, reportPath }) };
  };

  // backlog.feat.junit-xml-test-results: honoured ONLY at the command-override and configured
  // testCommand branches. The configured report is read-only to rks: it is contained here, BEFORE
  // the spawn, and travels as junitReport, never as reportPath (so spawnTestRun never mkdirs or
  // removes it). A refusal is logged; the test command still runs with its exit-code verdict.
  // Returns null when results were not requested or the setting is absent: behaviour is unchanged.
  const junitCollection = () => {
    if (!collectTestResults) return null;
    const setting = resolveJunitReportSetting(projectRoot);
    if (!setting) return null;
    const junitReport = resolveJunitReport(projectRoot, setting.value);
    if (junitReport.refused) {
      console.error(`[rks.exec] runProjectTests - junit report refused (${junitReport.refused}): ${String(setting.value)}`);
    }
    return { adapter: JUNIT, reportPath: null, args: [], junitReport };
  };

  // A caller-supplied argv (the full-suite gate's fullSuiteGate.command) wins over the
  // declared testCommand and both built-in branches.
  if (commandOverride && typeof commandOverride.cmd === "string" && commandOverride.cmd.trim() !== "") {
    const cmd = commandOverride.cmd;
    const overrideArgs = Array.isArray(commandOverride.args) ? [...commandOverride.args] : [];
    const c = junitCollection() ?? collectionFor(cmd, overrideArgs, false);
    const args = [...overrideArgs, ...c.args, ...(testPaths || [])];
    return spawnTestRun(projectRoot, { cmd, args, timeout, collectTestResults, adapter: c.adapter, reportPath: c.reportPath, testPaths: testPaths || [], junitReport: c.junitReport ?? null });
  }

  if (configuredTestCommand) {
    const cmd = configuredTestCommand.cmd;
    const c = junitCollection() ?? collectionFor(cmd, configuredTestCommand.args, false);
    const args = [...configuredTestCommand.args, ...c.args, ...(testPaths || [])];
    return spawnTestRun(projectRoot, { cmd, args, timeout, collectTestResults, adapter: c.adapter, reportPath: c.reportPath, testPaths: testPaths || [], junitReport: c.junitReport ?? null });
  }

  // backlog.feat.exec-use-detected-test-runner (decision 3, 2026-12-06): with no command set, the root
  // folder's detection result may choose one supported runner. When it chooses none, the run below is
  // exactly the one that ran before this story, and the reason is logged.
  const detected = detectRootRunner(projectRoot);
  const choice = chooseRunner(projectRoot, detected);
  if (!choice.name) console.error(`[rks.exec] runProjectTests - no test runner chosen: ${choice.why}`);
  if (choice.name && choice.name !== "vitest" && testPaths && testPaths.length > 0) {
    const base = DETECTED_RUNNER_COMMANDS[choice.name];
    const c = collectionFor(base.cmd, base.args, false);
    const args = [...base.args, ...c.args, ...testPaths];
    return spawnTestRun(projectRoot, { cmd: base.cmd, args, timeout, collectTestResults, adapter: c.adapter, reportPath: c.reportPath, testPaths });
  }

  if (testPaths && testPaths.length > 0) {
    // Pass --timeout so vitest-runner's internal wall-clock matches spawnSync's
    // outer timeout, leaving a 5s buffer for graceful cleanup.
    const vitestTimeout = Math.max(timeout - 5000, 30000);
    const cmd = "node";
    const partitions = partitionByConfig(projectRoot, testPaths, { routeAllTiers: routeAllTiers === true });
    const results = partitions.map((part) => {
      const c = collectionFor(cmd, ["scripts/vitest-runner.mjs"], true,
        partitionReportName(collectTestResults?.reportName, part.tier, partitions.length));
      const args = ["scripts/vitest-runner.mjs", "--config", part.config, "--timeout", String(vitestTimeout),
        ...bailArgs, ...c.args, ...part.paths];
      return spawnTestRun(projectRoot, { cmd, args, timeout, collectTestResults, adapter: c.adapter, reportPath: c.reportPath, testPaths: part.paths });
    });
    const scoped = results.length === 1 ? results[0] : mergePartitionResults(results, collectTestResults);
    // No runner sign and no seeded config: the built-in run above is the one that ran before this story.
    // Its result also names rks's default runner for the root's ecosystem (decision 2). Nothing is installed.
    if (detected.outcome === "none" && !choice.name) {
      const { offer, why } = defaultRunnerOffer(projectRoot, detected.signs);
      if (offer) scoped.offer = offer;
      else console.error(`[rks.exec] runProjectTests - no runner setup is offered: ${why}`);
    }
    return scoped;
  }

  // No named test files: detectTestRunner's command runs as before this story, except that a chosen
  // runner with no package script runs its own command (a seeded config alone never falls back to
  // npx vitest run, because it does not show vitest is installed), and a package script in a root with
  // no runner sign and no seeded config is not run (decision 5). Only where no command is left is the
  // run not tested; that is exactly where the old skip-reported-as-passed was returned.
  let runner = detectTestRunner(projectRoot);
  if (!runner && choice.name && !choice.seeded) runner = DETECTED_RUNNER_COMMANDS[choice.name];
  const scriptWithoutSign = Boolean(runner) && detected.outcome === "none" && !choice.name;
  if (!runner || scriptWithoutSign) {
    let why = choice.why;
    if (scriptWithoutSign) why = "a package test script was found, but no test runner sign";
    else if (choice.seeded) why = `only an rks-seeded vitest config (${choice.seededFiles.join(", ")}) was found, and no package test script`;
    return notTestedResult(detected, why);
  }
  const c = collectionFor(runner.cmd, runner.args, false);
  const args = collectTestResults ? [...runner.args, ...c.args] : runner.args;
  return spawnTestRun(projectRoot, { cmd: runner.cmd, args, timeout, collectTestResults, adapter: c.adapter, reportPath: c.reportPath, testPaths: [] });
}

/**
 * Whether a verification result is an observed test execution
 * (backlog.fix.exec-tests-passed-requires-observed-execution). False for no run (null or
 * undefined), a skipped run, a spawn failure, a run that found no tests (noTestsFound, which
 * every proven-empty run also carries) and a run whose counts line shows zero executed. True
 * for an observed spawn that executed tests or whose count is unknown, passed or failed.
 */
export function testsRanFromVerification(verification) {
  if (!verification || typeof verification !== "object") return false;
  if (verification.skipped === true) return false;
  if (verification.spawnError) return false;
  if (verification.noTestsFound === true) return false;
  if (verification.executedCount === 0) return false;
  return true;
}

// Output limit per stream for a test run. Node's own default is 1 MB, which a whole-tier run can pass.
// Kept at 64 MB so stdout + stderr of every partition still fit in one JavaScript string.
const TEST_RUN_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
// How much of a limit-stopped run's output is kept: the end, where the runner was when it stopped.
const OUTPUT_LIMIT_TAIL_CHARS = 20_000;

/**
 * Why a test run was stopped before it finished, or null when it was not
 * (backlog.fix.test-run-large-output-reported-as-timeout). spawnSync ends a child with SIGTERM both
 * on a timeout and on an output overflow, so the error code decides and the signal alone does not.
 * SIGTERM with neither code keeps its existing "timeout" label.
 */
function stoppedRunCause(result) {
  if (result.error?.code === "ENOBUFS") return "output_limit_exceeded";
  if (result.error?.code === "ETIMEDOUT" || result.signal === "SIGTERM") return "timeout";
  return null;
}

/** One spawn of the test runner and its result. */
function spawnTestRun(projectRoot, { cmd, args, timeout, collectTestResults, adapter, reportPath, testPaths, junitReport = null }) {
  // A stale report from an earlier run must never be read as this run's outcome.
  if (reportPath) {
    try {
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.rmSync(reportPath, { force: true });
    } catch { /* an unremovable report is caught below: parse reads only what this run wrote */ }
  }

  // The argv observed at the spawn site, stamped on every result this function returns.
  const command = { cmd, args: [...(args || [])] };

  // The configured JUnit report is never deleted: its freshness is decided against this read-only
  // stat taken immediately before the spawn (backlog.feat.junit-xml-test-results).
  const junit = junitReport ? { ...junitReport, before: snapshotJunitReport(junitReport) } : null;

  const result = spawnSync(cmd, args, {
    cwd: projectRoot,
    encoding: "utf8",
    timeout,
    maxBuffer: TEST_RUN_MAX_OUTPUT_BYTES,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // A run stopped before it finished is never a pass, whatever its exit code or partial output say.
  const stopped = stoppedRunCause(result);
  if (stopped) {
    let output = "Test run timed out";
    if (stopped === "output_limit_exceeded") {
      const limitMb = TEST_RUN_MAX_OUTPUT_BYTES / (1024 * 1024);
      const tail = stripAnsi((result.stdout || "").slice(-OUTPUT_LIMIT_TAIL_CHARS) + (result.stderr || "").slice(-OUTPUT_LIMIT_TAIL_CHARS));
      output = `Test run stopped: it printed more than the ${limitMb} MB output limit. End of its output:\n${tail}`;
      console.error(`[rks.exec] runProjectTests - test run stopped at the ${limitMb} MB output limit: ${cmd} ${(args || []).join(" ")}`);
    }
    return {
      passed: false,
      skipped: false,
      output,
      summary: stopped,
      command,
      ...(collectTestResults ? { testResults: normalizeResult(UNAVAILABLE(stopped), runnerIdOf(adapter)) } : {}),
    };
  }

  const output = stripAnsi((result.stdout || "") + (result.stderr || ""));

  // File-based debug logging to help diagnose environment differences between CLI and MCP
  try {
    const debugPath = path.join(projectRoot, '.rks', 'test-runner-debug.json');
    // Ensure directory exists
    fs.mkdirSync(path.dirname(debugPath), { recursive: true });
    const debugBytes = JSON.stringify({
      timestamp: new Date().toISOString(),
      projectRoot,
      runner: { cmd, args },
      result: {
        status: result.status,
        signal: result.signal,
        outputLength: output.length,
        outputPreview: output.slice(0, 2000)
      }
    }, null, 2);
    fs.writeFileSync(debugPath, debugBytes);
    // backlog.feat.guard-change-refused-before-build (AC52(c)): recorded into the open run ledger from the
    // bytes written (a no-op with no rks_exec run open), so the guard-write check exempts exactly these bytes.
    recordExecOwnWrite(projectRoot, 'runProjectTests', debugPath, debugBytes);
    const fullOutputPath = path.join(projectRoot, '.rks', 'test-runner-full-output.txt');
    fs.writeFileSync(fullOutputPath, output);
    recordExecOwnWrite(projectRoot, 'runProjectTests', fullOutputPath, output);
  } catch (err) {
    // Debug logging should never break test execution
  }

  // Debug: log exit code, signal, and a truncated output to help diagnose false positive test failures
  try {
    console.error(`[rks.exec] runProjectTests - cmd: ${cmd} ${args ? args.join(' ') : ''}, exitCode: ${result.status}, signal: ${result.signal}`);
    console.error(`[rks.exec] runProjectTests - output (truncated 2000 chars): ${output.slice(0, 2000)}`);
  } catch (err) {
    console.warn(`[rks.exec] runProjectTests - failed to log debug info: ${err && err.message ? err.message : String(err)}`);
  }

  // Per-test outcomes, read once: only from a report THIS run wrote (a stale one was removed above).
  // Defensive: a collector that throws yields an unavailable record (never a pass, never an override).
  let collected = null;
  if (collectTestResults) {
    try {
      collected = normalizeResult(adapter.collect({ output, reportPath, projectRoot, junitReport: junit }), runnerIdOf(adapter));
    } catch (err) {
      console.error(`[rks.exec] runProjectTests - collecting per-test results threw: ${err && err.message ? err.message : String(err)}`);
      collected = normalizeResult(UNAVAILABLE("results_collection_threw"), runnerIdOf(adapter));
    }
  }

  // Zero files selected is not a pass and not an ordinary failure: never passed, even on exit 0.
  // The adapter is null when results were not requested; the no-tests check still needs the runner.
  // The zero-selection text alone is not the verdict (backlog.fix.full-suite-gate-false-no-tests-found):
  // when this run's own vitest/jest report shows executed tests for every requested path, the text
  // came from a test's logged output, not from the runner's selection, and the run is judged normally.
  // With a junit report the adapter only supplies results: the adapter chosen from the command line
  // decides zero-selection, so a junit run that selected no tests is never reported as passed.
  const zeroSelectionAdapter = junitReport ? adapterFor(cmd, args) : (adapter ?? adapterFor(cmd, args));
  if (zeroSelectionAdapter.isZeroSelection(output)) {
    const reportBacked = Boolean(reportPath) && adapter.writesReport;
    if (!(reportBacked && reportShowsExecutedTests(collected, testPaths))) {
      return {
        passed: false,
        skipped: false,
        output,
        summary: "no test files found",
        exitCode: result.status,
        noTestsFound: true,
        noTestsFoundPaths: [...(testPaths || [])],
        command,
        ...(collectTestResults ? { testResults: collected } : {}),
      };
    }
    console.error(
      `[rks.exec] runProjectTests - zero-selection text found in output, but this run's ${adapter.id} report ` +
        `shows executed tests for every requested path: not a no-tests run (the text came from test output)`,
    );
  }

  // The observation behind the verdict (backlog.fix.exec-tests-passed-requires-observed-execution).
  // spawnError: the spawn itself failed (e.g. ENOENT), so nothing executed.
  // executedCount = passed + failed + error + xfailed + xpassed when
  // parsePytestCounts(output).available is true, and null otherwise (vitest, jest, unrecognised).
  const spawnError = result.error ? String(result.error.message || result.error) : null;
  const counts = parsePytestCounts(output);
  const executedCount = counts.available
    ? counts.passed + counts.failed + counts.error + counts.xfailed + counts.xpassed
    : null;
  const testResultsField = collectTestResults ? { testResults: collected } : {};

  // Proven empty: exit 0, yet the counts line shows zero tests executed (pytest's empty-run
  // line, or a skipped-only run). Never a pass. It also carries noTestsFound, so exec's
  // non-refinable no_tests_found exit and the ship gate's no_tests_found block both apply;
  // noTestsExecuted lets the pre-apply baseline refuse it as baseline_no_tests_executed.
  if (!spawnError && result.status === 0 && executedCount === 0) {
    return {
      passed: false,
      skipped: false,
      output,
      summary: "no tests executed",
      exitCode: result.status,
      noTestsFound: true,
      noTestsExecuted: true,
      noTestsFoundPaths: [...(testPaths || [])],
      spawnError,
      executedCount,
      command,
      ...testResultsField,
    };
  }

  if (executedCount === null && !spawnError) {
    console.error(`[rks.exec] runProjectTests - executed-test count unknown (no pytest counts line): verdict decided by exit code alone (exitCode: ${result.status})`);
  }

  const passed = result.status === 0 && !spawnError;
  return {
    passed,
    skipped: false,
    output,
    summary: spawnError ? `spawn failed: ${spawnError}` : (passed ? "all tests passed" : "tests failed"),
    exitCode: result.status,
    spawnError,
    executedCount,
    command,
    ...testResultsField,
  };
}

/**
 * Combine per-tier partition results into one: passed only if every partition passed;
 * exitCode is the first non-zero partition's (0 only when all are 0); output concatenated;
 * noTestsFound when any partition reports it, naming that partition's paths. Merged
 * testResults are unavailable (with the first unavailable partition's reason) if any are.
 */
export function mergePartitionResults(results, collectTestResults) {
  const passed = results.every((r) => r.passed === true);
  const firstBad = results.find((r) => r.exitCode !== 0);
  const noTests = results.filter((r) => r.noTestsFound);
  const firstFailed = results.find((r) => !r.passed);
  const merged = {
    passed,
    skipped: false,
    output: results.map((r) => r.output || "").join("\n"),
    summary: passed ? "all tests passed" : (noTests.length > 0 ? "no test files found" : firstFailed.summary || "tests failed"),
    exitCode: firstBad ? (firstBad.exitCode ?? null) : 0,
    // Each partition's spawned argv, in spawn order. No single `command`: none ran alone.
    commands: results.map((r) => r.command),
    // The first partition's spawn failure, if any; a sum only when every partition observed a count.
    spawnError: results.find((r) => r.spawnError)?.spawnError ?? null,
    executedCount: results.every((r) => typeof r.executedCount === "number")
      ? results.reduce((n, r) => n + r.executedCount, 0)
      : null,
  };
  if (noTests.length > 0) {
    merged.noTestsFound = true;
    merged.noTestsFoundPaths = noTests.flatMap((r) => r.noTestsFoundPaths || []);
    if (noTests.some((r) => r.noTestsExecuted)) merged.noTestsExecuted = true;
  }
  if (collectTestResults) merged.testResults = normalizeResult(mergeTestResults(results.map((r) => r.testResults)));
  return merged;
}

/** Union per-test outcomes across partitions; keeps available, runner and source. */
function mergeTestResults(list) {
  const unavailable = list.find((r) => !r || !r.available);
  if (unavailable) {
    return {
      ...UNAVAILABLE(unavailable?.reason || "report_missing"),
      runner: unavailable?.runner ?? list.find((r) => r?.runner)?.runner ?? null,
    };
  }
  const cat = (k) => [...new Set(list.flatMap((r) => r[k] || []))];
  return {
    available: true,
    runner: list[0].runner || null,
    source: list[0].source || null,
    passed: cat("passed"),
    failed: cat("failed"),
    error: cat("error"),
    failing: [...new Set([...cat("failing"), ...cat("failed"), ...cat("error")])],
    xfailed: cat("xfailed"),
    xpassed: cat("xpassed"),
    skipped: cat("skipped"),
    skippedCount: list.reduce((n, r) => n + (r.skippedCount || 0), 0),
    deselectedCount: list.reduce((n, r) => n + (r.deselectedCount || 0), 0),
  };
}

/**
 * The run_command policy file, relative to the project root. loadCommandPolicy reads it and
 * isCommandPolicyTarget guards it, so the reader and the guard cannot name different files.
 */
export const COMMAND_POLICY_RELATIVE_PATH = ".routekit/command-policy.yaml";

/**
 * True when a plan step target resolves to the command policy file. Path-based, not string-based:
 * resolved against projectRoot, separators normalized to "/", compared case-insensitively
 * (APFS default volumes are case-insensitive). A target outside projectRoot never matches.
 */
export function isCommandPolicyTarget(projectRoot, target) {
  if (typeof target !== "string" || !target.trim()) return false;
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, target);
  const rel = path.relative(root, resolved).split(path.sep).join("/");
  if (rel.toLowerCase() === COMMAND_POLICY_RELATIVE_PATH.toLowerCase()) return true;

  // backlog.fix.command-policy-integrity-across-runs (F12): a target that reaches the policy file
  // through a symlink (a symlinked directory, or a symlink file) resolves to it on disk. The realpath
  // of the target's nearest EXISTING ancestor, joined with the remaining not-yet-existing segments,
  // is compared with the realpath of the policy file. With no policy file the lexical rule alone applies.
  let policyReal;
  try {
    policyReal = fs.realpathSync(path.join(root, ...COMMAND_POLICY_RELATIVE_PATH.split("/")));
  } catch {
    return false;
  }
  const rest = [];
  let cur = resolved;
  for (;;) {
    let real = null;
    try {
      real = fs.realpathSync(cur);
    } catch {
      real = null;
    }
    if (real !== null) {
      const candidate = rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
      return candidate.toLowerCase() === policyReal.toLowerCase();
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    rest.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * backlog.fix.exec-commit-set-protected-paths: the built-in governance floor. A path under one of
 * these prefixes (or equal to one without its trailing slash) is a governance path no on-rail exec
 * mechanism may write or commit. No operator config can shrink this set; .rks/protected-files.yml
 * patterns are only ever ADDED on top of it.
 */
export const GOVERNANCE_PATH_PREFIXES = Object.freeze([".routekit/", ".rks/", ".claude/", ".git/"]);

/**
 * The root-free, lexical half of isGovernancePath. `relPath` must already be a normalized,
 * root-relative, "/"-separated path (planDeclaredOutputs produces exactly that form). Compared
 * case-insensitively: equal to a prefix without its trailing slash, starting with a prefix, or equal
 * to COMMAND_POLICY_RELATIVE_PATH. A non-string or empty input fails closed (true).
 */
export function isGovernanceRelPath(relPath) {
  if (typeof relPath !== "string") return true;
  const rel = relPath.replace(/\\/g, "/").replace(/^(\.\/)+/, "").toLowerCase();
  if (!rel) return true;
  if (rel === COMMAND_POLICY_RELATIVE_PATH.toLowerCase()) return true;
  return GOVERNANCE_PATH_PREFIXES.some((prefix) => rel === prefix.slice(0, -1) || rel.startsWith(prefix));
}

/**
 * True when `relPath` is a governance path in `projectRoot`: backslashes converted to "/", resolved
 * against projectRoot (so "." and ".." collapse) and made relative, then matched by
 * isGovernanceRelPath; OR isCommandPolicyTarget (which also follows symlinks to the policy file);
 * OR an operator .rks/protected-files.yml pattern in `projectPatterns`. isProtectedPath is consulted
 * only when patterns are supplied, so callers that pass none never read that binding (several tests
 * factory-mock server/project.mjs without it). An unparsable or non-string input fails closed (true).
 */
export function isGovernancePath(projectRoot, relPath, projectPatterns = []) {
  if (typeof relPath !== "string" || !relPath.trim()) return true;
  let rel;
  try {
    const root = path.resolve(projectRoot);
    const resolved = path.resolve(root, relPath.trim().replace(/\\/g, "/"));
    rel = path.relative(root, resolved).split(path.sep).join("/");
  } catch {
    return true;
  }
  // A path outside projectRoot is not one of this project's governance paths (isCommandPolicyTarget
  // applies the same rule). The project root itself is not a governance path either.
  if (rel && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel) && isGovernanceRelPath(rel)) return true;
  try {
    if (isCommandPolicyTarget(projectRoot, relPath)) return true;
  } catch {
    return true;
  }
  if (Array.isArray(projectPatterns) && projectPatterns.length > 0) {
    if (isProtectedPath(rel, projectPatterns) || isProtectedPath(relPath, projectPatterns)) return true;
  }
  return false;
}

/** The policy loadCommandPolicy falls back to when the file is missing or unreadable. */
function defaultCommandPolicy() {
  return {
    auto_execute: ["git status", "git diff", "npm test", "npm run lint", "npm run build"],
    execute_with_plan_approval: ["git add", "git rm --cached", "git commit", "npm install"],
    require_explicit_confirmation: ["rm", "git reset", "git push --force", "git branch -D"],
  };
}

/** Parse policy file text exactly as loadCommandPolicy does (defaults on a parse failure). */
function parseCommandPolicyText(content) {
  try {
    const parsed = yaml.load(content);
    return parsed?.command_policy || defaultCommandPolicy();
  } catch {
    return defaultCommandPolicy();
  }
}

/**
 * Load command policy from project root.
 * Falls back to sensible defaults if file is missing.
 */
export function loadCommandPolicy(projectRoot) {
  const policyPath = path.join(projectRoot, ...COMMAND_POLICY_RELATIVE_PATH.split("/"));
  if (!fs.existsSync(policyPath)) return defaultCommandPolicy();

  try {
    const content = fs.readFileSync(policyPath, "utf8");
    return parseCommandPolicyText(content);
  } catch {
    return defaultCommandPolicy();
  }
}

// ---------------------------------------------------------------------------
// backlog.fix.command-policy-integrity-across-runs: the policy STATE (worktree bytes, index entry,
// HEAD blob) captured once per exec, compared after plan-influenced code runs, and restored.
// git is spawned argv-only (no shell) with an explicit timeout.
// ---------------------------------------------------------------------------

const POLICY_GIT_TIMEOUT_MS = 15_000;
const POLICY_PARTS = ["worktree", "index", "head"];

function policyGit(projectRoot, args) {
  let r;
  try {
    r = spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", timeout: POLICY_GIT_TIMEOUT_MS });
  } catch (err) {
    return { ok: false, stdout: "", error: err?.message || String(err) };
  }
  r = r || {};
  const stdout = typeof r.stdout === "string" ? r.stdout : "";
  const stderr = typeof r.stderr === "string" ? r.stderr : "";
  if (r.error || r.status !== 0) {
    const why = r.error ? (r.error.message || String(r.error)) : `exit ${r.status ?? "null"}${r.signal ? ` (${r.signal})` : ""}`;
    return { ok: false, stdout, error: `git ${args.join(" ")} failed: ${why}${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ""}` };
  }
  return { ok: true, stdout, error: null };
}

/** A git work tree in the sense exec uses (a .git entry at projectRoot), confirmed by git itself. */
function isPolicyGitWorkTree(projectRoot) {
  try {
    if (!fs.existsSync(path.join(projectRoot, ".git"))) return false;
  } catch {
    return false;
  }
  const r = policyGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  return r.ok && r.stdout.trim() === "true";
}

function policyAbsPath(projectRoot) {
  return path.join(projectRoot, ...COMMAND_POLICY_RELATIVE_PATH.split("/"));
}

function captureWorktree(projectRoot) {
  const abs = policyAbsPath(projectRoot);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return { exists: false, kind: null, symlink: false, linkTarget: null, bytes: null, sha256: null };
  }
  const symlink = st.isSymbolicLink();
  let linkTarget = null;
  if (symlink) {
    try { linkTarget = fs.readlinkSync(abs); } catch { linkTarget = null; }
  }
  let bytes = null;
  try {
    if (symlink || st.isFile()) bytes = fs.readFileSync(abs);
  } catch {
    bytes = null;
  }
  return {
    exists: true,
    kind: symlink ? "symlink" : (st.isFile() ? "file" : "other"),
    symlink,
    linkTarget,
    bytes,
    sha256: bytes ? createHash("sha256").update(bytes).digest("hex") : null,
  };
}

function captureIndex(projectRoot) {
  const r = policyGit(projectRoot, ["ls-files", "-s", "--", COMMAND_POLICY_RELATIVE_PATH]);
  if (!r.ok) return { mode: null, blob: null, error: r.error };
  const line = r.stdout.split("\n").find((l) => l.trim());
  if (!line) return null;
  const m = /^(\d+)\s+([0-9a-f]+)\s+(\d+)\t/.exec(line);
  if (!m) return { mode: null, blob: null, error: `unparsed ls-files line: ${line.slice(0, 200)}` };
  return { mode: m[1], blob: m[2] };
}

function captureHeadBlob(projectRoot) {
  const r = policyGit(projectRoot, ["rev-parse", "--verify", "--quiet", `HEAD:./${COMMAND_POLICY_RELATIVE_PATH}`]);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

function captureHeadCommit(projectRoot) {
  const r = policyGit(projectRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * Capture the command policy state: worktree { exists, kind, symlink, bytes, sha256 }, and in a git
 * work tree the index entry { mode, blob } (null when untracked), the HEAD blob (null when absent)
 * and headCommit (recorded only as a reset target). index, head and headCommit are null in a
 * non-git root, and comparisons then cover the worktree only.
 */
export function captureCommandPolicyState(projectRoot) {
  const worktree = Object.freeze(captureWorktree(projectRoot));
  const git = isPolicyGitWorkTree(projectRoot);
  if (!git) {
    return Object.freeze({ git: false, worktree, index: null, head: null, headCommit: null });
  }
  const index = captureIndex(projectRoot);
  return Object.freeze({
    git: true,
    worktree,
    index: index ? Object.freeze(index) : null,
    head: captureHeadBlob(projectRoot),
    headCommit: captureHeadCommit(projectRoot),
  });
}

function worktreeEqual(a, b) {
  const x = a || { exists: false };
  const y = b || { exists: false };
  if (Boolean(x.exists) !== Boolean(y.exists)) return false;
  if (!x.exists) return true;
  return (x.kind ?? null) === (y.kind ?? null)
    && Boolean(x.symlink) === Boolean(y.symlink)
    && (x.linkTarget ?? null) === (y.linkTarget ?? null)
    && (x.sha256 ?? null) === (y.sha256 ?? null);
}

function indexEqual(a, b) {
  if (!a || !b) return !a && !b;
  return (a.mode ?? null) === (b.mode ?? null) && (a.blob ?? null) === (b.blob ?? null) && (a.error ?? null) === (b.error ?? null);
}

/**
 * Compare two captures. parts ⊆ ["worktree", "index", "head"], derived only from the recorded fields.
 * head compares the policy BLOB at HEAD, never headCommit: a commit that moves HEAD without touching
 * the policy (exec's own commit) is not a change. index and head are compared only when both
 * captures come from a git work tree.
 */
export function compareCommandPolicyState(baseline, current) {
  const parts = [];
  if (!worktreeEqual(baseline?.worktree, current?.worktree)) parts.push("worktree");
  if (baseline?.git === true && current?.git === true) {
    if (!indexEqual(baseline.index, current.index)) parts.push("index");
    if ((baseline.head ?? null) !== (current.head ?? null)) parts.push("head");
  }
  return { changed: parts.length > 0, parts };
}

function restoreWorktree(projectRoot, baseline) {
  const abs = policyAbsPath(projectRoot);
  const want = baseline.worktree || { exists: false };
  let st = null;
  try { st = fs.lstatSync(abs); } catch { st = null; }
  if (st && (st.isSymbolicLink() || !st.isFile() || !want.exists || want.symlink || want.kind !== "file")) {
    // A symlink (or a directory, or a file the baseline did not have) is removed first, so the
    // write below can never follow a link to somewhere else.
    fs.rmSync(abs, { recursive: true, force: true });
  }
  if (!want.exists) return;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (want.symlink) {
    if (typeof want.linkTarget !== "string") throw new Error("baseline symlink target unknown");
    fs.symlinkSync(want.linkTarget, abs);
    return;
  }
  if (want.kind !== "file" || !want.bytes) throw new Error(`baseline worktree entry is not a readable regular file (${want.kind})`);
  fs.writeFileSync(abs, want.bytes);
}

function restoreIndex(projectRoot, baseline) {
  const want = baseline.index;
  if (want && want.error) throw new Error(`baseline index entry was not observed: ${want.error}`);
  const r = want
    ? policyGit(projectRoot, ["update-index", "--add", "--cacheinfo", `${want.mode},${want.blob},${COMMAND_POLICY_RELATIVE_PATH}`])
    : policyGit(projectRoot, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--", COMMAND_POLICY_RELATIVE_PATH]);
  if (!r.ok) throw new Error(r.error);
}

/**
 * Restore each named part to the baseline and report { restored, failed: [{ part, error }] }, each
 * part observed by re-capturing after its operation (never assumed).
 *   worktree: write the baseline bytes (any symlink removed first), or unlink when the baseline had none;
 *   index: git update-index --add --cacheinfo, or git rm --cached when the baseline had no entry;
 *   head: git reset --soft <baseline.headCommit> ONLY with { allowHeadReset: true } AND when the current
 *         HEAD descends from baseline.headCommit; otherwise head is reported failed and HEAD is not moved.
 *         After a successful reset the index and worktree are re-restored.
 */
export function restoreCommandPolicyState(projectRoot, baseline, parts, options = {}) {
  const restored = [];
  const failed = [];
  const requested = new Set((Array.isArray(parts) ? parts : []).filter((p) => POLICY_PARTS.includes(p)));
  const fail = (part, error) => failed.push({ part, error: String(error?.message || error) });
  if (!baseline || typeof baseline !== "object") {
    for (const part of requested) fail(part, "no baseline");
    return { restored, failed };
  }
  const gitRoot = baseline.git === true;

  if (requested.has("head")) {
    if (!gitRoot) {
      fail("head", "not a git work tree");
    } else if (options?.allowHeadReset !== true) {
      fail("head", "HEAD reset not allowed: the caller did not pass allowHeadReset: true");
    } else if (!baseline.headCommit) {
      fail("head", "baseline has no HEAD commit to reset to");
    } else {
      const anc = policyGit(projectRoot, ["merge-base", "--is-ancestor", baseline.headCommit, "HEAD"]);
      if (!anc.ok) {
        fail("head", `current HEAD does not descend from baseline HEAD ${baseline.headCommit}`);
      } else {
        const reset = policyGit(projectRoot, ["reset", "--soft", baseline.headCommit]);
        if (!reset.ok) {
          fail("head", reset.error);
        } else if ((captureHeadBlob(projectRoot) ?? null) !== (baseline.head ?? null)) {
          fail("head", "HEAD policy blob still differs from the baseline after git reset --soft");
        } else {
          restored.push("head");
          // The reset leaves the reverted commit's entries in the index and the worktree.
          const now = captureCommandPolicyState(projectRoot);
          if (!indexEqual(baseline.index, now.index)) requested.add("index");
          if (!worktreeEqual(baseline.worktree, now.worktree)) requested.add("worktree");
        }
      }
    }
  }

  if (requested.has("index")) {
    if (!gitRoot) {
      fail("index", "not a git work tree");
    } else {
      try {
        restoreIndex(projectRoot, baseline);
        if (indexEqual(baseline.index, captureIndex(projectRoot))) restored.push("index");
        else fail("index", "index entry still differs from the baseline after restore");
      } catch (err) {
        fail("index", err);
      }
    }
  }

  if (requested.has("worktree")) {
    try {
      restoreWorktree(projectRoot, baseline);
      if (worktreeEqual(baseline.worktree, captureWorktree(projectRoot))) restored.push("worktree");
      else fail("worktree", "worktree file still differs from the baseline after restore");
    } catch (err) {
      fail("worktree", err);
    }
  }

  return { restored, failed };
}

/** The policy object a capture's worktree bytes parse to, exactly as loadCommandPolicy would. */
export function commandPolicyFromState(state) {
  const bytes = state?.worktree?.bytes;
  if (!state?.worktree?.exists || !bytes) return defaultCommandPolicy();
  return parseCommandPolicyText(Buffer.from(bytes).toString("utf8"));
}

/**
 * Split a command or a policy pattern into argv words with the Bash-allowlist scanner.
 * Returns null when the scanner cannot prove a plain word list (fail closed, any reason).
 */
function argvWords(text) {
  const scan = scanShellWords(String(text ?? "").trim());
  return scan.ok && scan.words.length > 0 ? scan.words : null;
}

/** True when the pattern's words equal the command's leading argv words. */
function leadingWordsMatch(words, pattern) {
  const patternWords = argvWords(pattern);
  if (!patternWords || patternWords.length > words.length) return false;
  return patternWords.every((w, i) => words[i] === w);
}

/** True when the pattern's words equal the command's argv words exactly: same count, every word equal. */
function exactWordsMatch(words, pattern) {
  const patternWords = argvWords(pattern);
  if (!patternWords || patternWords.length !== words.length) return false;
  return patternWords.every((w, i) => words[i] === w);
}

/** The two policy tiers that execute a command. */
const EXECUTING_TIERS = ["auto_execute", "execute_with_plan_approval"];

/**
 * Policy entries that are a general-purpose code runner when written bare: matching is by leading
 * argv words, so a bare runner entry admits every argv that starts with it (node -e, npm run <any>,
 * git -c alias.x=!cmd, git config diff.external ...).
 */
const BARE_RUNNER_ENTRIES = new Set([
  "node", "nodejs", "npx", "npm", "npm run", "npm run-script", "npm exec", "npm x",
  "pnpm", "pnpm run", "pnpm exec", "pnpm dlx", "yarn", "yarn run", "yarn exec", "yarn dlx",
  "bun", "bun run", "bunx", "deno", "deno run", "deno eval", "python", "python3", "ruby", "perl",
  "php", "sh", "bash", "zsh", "dash", "fish", "ksh", "env", "xargs", "sudo", "git", "git config",
]);

/** Interpreters and shells whose inline-code flag turns an entry into a code runner. */
const INLINE_CODE_INTERPRETERS = new Set([
  "node", "nodejs", "bun", "deno", "python", "python3", "ruby", "perl", "php",
  "sh", "bash", "zsh", "dash", "fish", "ksh",
]);

const INLINE_CODE_LONG_FLAGS = ["--eval", "--print", "--require", "--import", "--loader", "--experimental-loader"];
const INLINE_CODE_SHORT_LETTERS = new Set(["e", "p", "c", "r"]);

/** True when an argv token is an inline-code flag (exact, --flag=value, or a short cluster holding one). */
function isInlineCodeFlag(token) {
  if (token.startsWith("--")) {
    return INLINE_CODE_LONG_FLAGS.some((f) => token === f || token.startsWith(`${f}=`));
  }
  if (/^-[A-Za-z]+$/.test(token)) {
    return [...token.slice(1)].some((ch) => INLINE_CODE_SHORT_LETTERS.has(ch));
  }
  return false;
}

/**
 * True when a policy entry is a runner entry: a bare interpreter / script runner (exact word match
 * against BARE_RUNNER_ENTRIES), or an interpreter / shell entry carrying an inline-code flag
 * (node -e, bash -c, python -c ...). A runner entry never admits a command in any executing tier.
 * An entry naming a specific target (node scripts/foo.mjs, npm run test:unit) is not a runner entry.
 */
export function isRunnerEntry(pattern) {
  const words = argvWords(pattern);
  if (!words) return false;
  // An absolute or relative interpreter path (/usr/bin/node) is the same interpreter.
  const lead = path.posix.basename(words[0]);
  const normalized = [lead, ...words.slice(1)];
  if (BARE_RUNNER_ENTRIES.has(normalized.join(" "))) return true;
  if (INLINE_CODE_INTERPRETERS.has(lead) && normalized.slice(1).some(isInlineCodeFlag)) return true;
  return false;
}

const verbSpec = (options, operand, namedOnly) =>
  Object.freeze({ options: Object.freeze(options), operand, namedOnly: Object.freeze(namedOnly) });

/**
 * backlog.fix.run-command-admits-only-exact-policy-argv: the verbs the runner understands. A policy
 * entry, and a plan-tier command it admits, must have a shape this table accepts; anything else never
 * executes, whatever an operator writes. Keys are literal leading argv words, so a path-qualified lead
 * (/usr/bin/git) is not the verb. For each verb:
 *   options   - option words admitted after the verb, exact spellings only (an abbreviation is unknown);
 *   operand   - "path" (literal paths), "message" (exactly -m <msg>), "package" (bare registry names),
 *               "script" (one npm script name), "ref" (a git ref or path, always named-only), or null
 *               (no operands);
 *   namedOnly - forms never admitted as trailing words of a shorter entry: a command holding one runs
 *               only when an executing-tier entry names its exact argv. For "package", every operand
 *               that is not a bare registry name is named-only as well; for "ref", every operand that
 *               is not option-shaped is, so git checkout <ref> runs only through an entry naming that
 *               exact argv.
 */
export const VERB_GRAMMAR = Object.freeze({
  "git status": verbSpec(["--short", "-s", "--porcelain", "--branch", "-b"], null, []),
  "git diff": verbSpec(["--stat", "--name-only", "--name-status", "--cached", "--staged"], null, []),
  "git log": verbSpec(["--oneline"], null, []),
  "git add": verbSpec([], "path", ["-p", "--patch", "-e", "--edit", "--pathspec-from-file", "-i", "--interactive"]),
  "git rm --cached": verbSpec([], "path", []),
  "git commit": verbSpec([], "message", [
    "--no-verify", "-n", "-S", "--gpg-sign", "-e", "--edit", "-c", "--reedit-message", "-F", "--file", "--template", "-t",
  ]),
  "git checkout": verbSpec([], "ref", ["--"]),
  "npm test": verbSpec([], null, []),
  "npm run": verbSpec([], "script", []),
  "npm install": verbSpec([], "package", ["--script-shell", "--prefix", "--userconfig", "--node-options", "--"]),
});

/** Grammar verbs, longest first, so "git rm --cached" is tried before any shorter verb. */
const GRAMMAR_VERBS = Object.freeze(
  Object.keys(VERB_GRAMMAR)
    .map((verb) => Object.freeze({ verb, words: verb.split(" ") }))
    .sort((a, b) => b.words.length - a.words.length),
);

const NPM_SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/;

/** The VERB_GRAMMAR verb whose literal words begin `words`, as { verb, spec, wordCount }, or null. */
function grammarFor(words) {
  for (const { verb, words: verbWords } of GRAMMAR_VERBS) {
    if (verbWords.length <= words.length && verbWords.every((w, i) => words[i] === w)) {
      return { verb, spec: VERB_GRAMMAR[verb], wordCount: verbWords.length };
    }
  }
  return null;
}

/** A literal path operand: not option-shaped (so not "--"), no glob characters, no ":" pathspec magic. */
function isLiteralPathOperand(word) {
  return word.length > 0 && !word.startsWith("-") && !word.startsWith(":") && !/[*?[\]]/.test(word);
}

/**
 * A bare registry package name (optionally @scope/name, optionally @version). Fails for a local path,
 * tarball, URL, file: or git+ spec: a leading ".", "/", "~" or "-", any ":", or a "/" outside @scope/.
 */
function isBareRegistryPackage(word) {
  if (!word || /^[-.\/~]/.test(word) || word.includes(":")) return false;
  const slash = word.indexOf("/");
  if (slash === -1) return true;
  return word.startsWith("@") && slash > 1 && word.indexOf("/", slash + 1) === -1;
}

/** True when `word` is one of the verb's named-only forms (exact, --opt=value, or a short cluster letter). */
function isNamedOnlyForm(spec, word) {
  for (const form of spec.namedOnly) {
    if (word === form) return true;
    if (form.startsWith("--") && form !== "--" && word.startsWith(`${form}=`)) return true;
    if (/^-[A-Za-z]$/.test(form) && /^-[A-Za-z]+$/.test(word) && word.slice(1).includes(form[1])) return true;
  }
  if (spec.operand === "ref") return !word.startsWith("-");
  return spec.operand === "package" && !word.startsWith("-") && !isBareRegistryPackage(word);
}

/** True when every word after the verb is accepted by the verb's grammar (named-only forms never are). */
function verbArgsAccepted(spec, args) {
  if (args.some((word) => isNamedOnlyForm(spec, word))) return false;
  switch (spec.operand) {
    case "path":
      return args.every((word) => spec.options.includes(word) || isLiteralPathOperand(word));
    case "message":
      return args.length === 0 || (args.length === 2 && args[0] === "-m" && args[1].length > 0 && !args[1].startsWith("-"));
    case "package":
      return args.every((word) => spec.options.includes(word) || isBareRegistryPackage(word));
    case "script":
      return args.length === 1 && NPM_SCRIPT_NAME.test(args[0]);
    default:
      return args.every((word) => spec.options.includes(word));
  }
}

/**
 * Why an executing-tier entry has a shape the runner does not understand ("entry_shape"), or null when
 * it is admissible: a grammar verb followed by words its grammar accepts, or by words holding a
 * named-only form (that entry admits only its exact argv); or an exact <interpreter> <script-path> pair
 * with no option words (admits only its exact argv). Runner entries are judged by isRunnerEntry.
 */
export function entryShapeRefusal(pattern) {
  const words = argvWords(pattern);
  if (!words) return "entry_shape";
  const grammar = grammarFor(words);
  if (grammar) {
    const args = words.slice(grammar.wordCount);
    if (args.length === 0 && grammar.spec.operand !== "script") return null;
    if (verbArgsAccepted(grammar.spec, args)) return null;
    if (args.some((word) => isNamedOnlyForm(grammar.spec, word))) return null;
    return "entry_shape";
  }
  if (words.length === 2 && INLINE_CODE_INTERPRETERS.has(words[0]) && !words[1].startsWith("-")) return null;
  return "entry_shape";
}

/**
 * True when one executing-tier entry admits the command's argv words. auto_execute admits only the
 * exact argv an entry names. execute_with_plan_approval also admits a command that lead-matches a
 * grammar-verb entry holding no named-only form, when the grammar accepts every word after the verb.
 */
function entryAdmits(words, pattern, tier) {
  if (isRunnerEntry(pattern) || entryShapeRefusal(pattern)) return false;
  if (exactWordsMatch(words, pattern)) return true;
  if (tier !== "execute_with_plan_approval") return false;
  if (!leadingWordsMatch(words, pattern)) return false;
  const grammar = grammarFor(words);
  if (!grammar) return false;
  const entryArgs = argvWords(pattern).slice(grammar.wordCount);
  if (entryArgs.some((word) => isNamedOnlyForm(grammar.spec, word))) return false;
  return verbArgsAccepted(grammar.spec, words.slice(grammar.wordCount));
}

/**
 * Every executing-tier entry of a policy that never admits, as [{ tier, entry, reason }], in tier then
 * file order: reason "runner_entry" when isRunnerEntry refuses it, otherwise "entry_shape" when
 * entryShapeRefusal does.
 */
export function refusedPolicyEntries(policy) {
  const refused = [];
  for (const tier of EXECUTING_TIERS) {
    const entries = Array.isArray(policy?.[tier]) ? policy[tier] : [];
    for (const entry of entries) {
      if (isRunnerEntry(entry)) refused.push({ tier, entry, reason: "runner_entry" });
      else if (entryShapeRefusal(entry)) refused.push({ tier, entry, reason: "entry_shape" });
    }
  }
  return refused;
}

/**
 * The first refusedPolicyEntries element whose entry lead-matches the command's argv words, or
 * null when none does or the command does not scan.
 */
export function refusedEntryFor(command, policy) {
  const words = argvWords(command);
  if (!words) return null;
  return refusedPolicyEntries(policy).find((r) => leadingWordsMatch(words, r.entry)) ?? null;
}

/**
 * Built-in, policy-independent destructive-flag rules. Each rule names a verb (leading argv words)
 * and what in the argv after the verb vetoes it: a short-flag letter (clusters expanded letter by
 * letter), a long option (exact or --opt= prefix), a positional refspec prefix, or any invocation.
 * Scanning stops at the first "--" token (everything after it is a pathspec), except for a rule with
 * refspecPrefixes (git push), whose words after "--" are still a repository and refspecs.
 */
export const DESTRUCTIVE_FLAG_RULES = Object.freeze([
  Object.freeze({ verb: "git branch", short: ["D", "M", "C", "f"], long: ["--force"] }),
  Object.freeze({
    verb: "git push",
    short: ["f", "d"],
    long: ["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune"],
    refspecPrefixes: ["+", ":"],
  }),
  Object.freeze({ verb: "git reset", long: ["--hard", "--merge", "--keep"] }),
  Object.freeze({ verb: "git checkout", short: ["f", "B"], long: ["--force"] }),
  Object.freeze({ verb: "git clean", any: true }),
  Object.freeze({ verb: "rm", any: true }),
]);

/**
 * The built-in destructive-flag veto. Accepts a command string or its argv words and returns
 * { verb, match } for the first DESTRUCTIVE_FLAG_RULES hit, or null. classifyCommand calls this
 * one function, so a caller can tell a built-in veto from a policy-entry veto without a second
 * copy of the rule table. Ambiguity fails closed: a short cluster holding a vetoed letter is
 * vetoed even if a value-taking option would have consumed it; a long option that is a prefix
 * abbreviation of a vetoed option is vetoed (git accepts unambiguous abbreviations); a
 * path-qualified git or rm lead, and git with a global option before the subcommand, are vetoed
 * rather than left unmatched (backlog.fix.run-command-admits-only-exact-policy-argv).
 */
export function builtinVetoFor(commandOrWords) {
  const words = Array.isArray(commandOrWords) ? commandOrWords : argvWords(commandOrWords);
  if (!words || words.length === 0) return null;
  const lead = String(words[0]);
  const leadBase = path.posix.basename(lead);
  if ((leadBase === "git" || leadBase === "rm") && lead !== leadBase) return { verb: leadBase, match: lead };
  if (lead === "git" && words.length > 1 && String(words[1]).startsWith("-")) {
    return { verb: "git", match: String(words[1]) };
  }
  for (const rule of DESTRUCTIVE_FLAG_RULES) {
    if (!leadingWordsMatch(words, rule.verb)) continue;
    if (rule.any) return { verb: rule.verb, match: "*" };
    const rest = words.slice(argvWords(rule.verb).length);
    let afterDashDash = false;
    for (const token of rest) {
      if (token === "--" && !afterDashDash) {
        // git push still reads a repository and refspecs after "--"; every other rule's words are pathspecs.
        if (!rule.refspecPrefixes) break;
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && token.startsWith("--")) {
        const name = token.split("=")[0];
        const hit = (rule.long || []).find((opt) => name === opt || (name.length > 2 && opt.startsWith(name)));
        if (hit) return { verb: rule.verb, match: hit };
      } else if (!afterDashDash && token.startsWith("-") && token.length > 1) {
        const hit = [...token.slice(1)].find((ch) => (rule.short || []).includes(ch));
        if (hit) return { verb: rule.verb, match: `-${hit}` };
      } else if ((rule.refspecPrefixes || []).some((p) => token.startsWith(p))) {
        return { verb: rule.verb, match: token };
      }
    }
  }
  return null;
}

/**
 * Classify a command against the policy.
 * Returns one of: shell_syntax_rejected, require_explicit_confirmation, auto_execute,
 * execute_with_plan_approval, unknown. Precedence is pinned, first match wins:
 * shell_syntax_rejected -> built-in destructive veto -> policy require_explicit_confirmation ->
 * auto_execute -> execute_with_plan_approval -> unknown. Runner entries, and entries whose shape
 * VERB_GRAMMAR does not accept, never admit. auto_execute admits only the exact argv an entry names;
 * execute_with_plan_approval also admits trailing words its verb's grammar accepts. A tier that is
 * not an array is empty.
 */
export function classifyCommand(command, policy) {
  const cmd = (command || "").trim();
  if (!cmd) return "unknown";

  // Fail closed: shell syntax never reaches a tier and is never passed to an executor.
  const words = argvWords(cmd);
  if (!words) return "shell_syntax_rejected";

  // Built-in destructive-flag veto: policy-independent, checked before the policy's own entries.
  if (builtinVetoFor(words)) return "require_explicit_confirmation";

  const tier = (name) => (Array.isArray(policy?.[name]) ? policy[name] : []);

  // Confirmation is a veto, so it is checked before either executing tier.
  for (const pattern of tier("require_explicit_confirmation")) {
    if (leadingWordsMatch(words, pattern)) return "require_explicit_confirmation";
  }

  for (const pattern of tier("auto_execute")) {
    if (entryAdmits(words, pattern, "auto_execute")) return "auto_execute";
  }

  for (const pattern of tier("execute_with_plan_approval")) {
    if (entryAdmits(words, pattern, "execute_with_plan_approval")) return "execute_with_plan_approval";
  }

  return "unknown";
}

/**
 * Execute a command WITHOUT a shell: argv words from the fail-closed scanner, spawned directly.
 * Returns { code, stdout, stderr, duration, error?, spawnError? }
 */
export async function executeCommand(command, options = {}) {
  const { timeout = 300000, cwd = process.cwd() } = options;
  const startTime = Date.now();

  const words = argvWords(command);
  if (!words) throw new Error(`executeCommand refused a command it cannot split into argv words: ${command}`);
  const [bin, ...args] = words;

  // No shell, but still a managed process group so grandchildren are cleaned up on timeout.
  let outcome;
  try {
    outcome = await spawnManaged(bin, args, { timeoutMs: timeout, cwd, allowedExitCodes: ALL_EXIT_CODES });
  } catch (err) {
    // A spawn failure arrives from the child 'error' event carrying a string errno. Report it as
    // the failed exit /bin/sh used to produce (127 not found, 126 cannot execute), decided by that errno.
    if (!err || typeof err.code !== "string") throw err;
    return {
      code: err.code === "ENOENT" ? 127 : 126,
      stdout: "",
      stderr: String(err.message || err.code),
      duration: Date.now() - startTime,
      error: true,
      spawnError: err.code,
    };
  }
  const { code, stdout, stderr } = outcome;
  return {
    code,
    stdout: stdout || "",
    stderr: stderr || "",
    duration: Date.now() - startTime,
    ...(code !== 0 ? { error: true } : {}),
  };
}

/**
 * Main handler for run_command plan steps.
 * Classifies command, decides whether to execute based on policy and planApproved flag.
 * Returns { command, classification, executed?, exec?, skipped?, reason? }
 */
export async function handleRunCommandStep(command, options = {}) {
  const { projectRoot = process.cwd(), planApproved = false, timeout = 300000 } = options;

  // An injected policy (a per-apply snapshot) is used as-is, with no read from disk.
  const policy = options.policy && typeof options.policy === "object"
    ? options.policy
    : loadCommandPolicy(projectRoot);
  const classification = classifyCommand(command, policy);

  const result = { command, classification };

  if (classification === "auto_execute") {
    result.exec = await executeCommand(command, { timeout, cwd: projectRoot });
    result.executed = true;
  } else if (classification === "execute_with_plan_approval") {
    if (planApproved) {
      result.exec = await executeCommand(command, { timeout, cwd: projectRoot });
      result.executed = true;
    } else {
      result.skipped = true;
      result.reason = "requires_plan_approval";
    }
  } else if (classification === "shell_syntax_rejected") {
    // The scanner could not prove a plain word list: nothing is spawned.
    result.skipped = true;
    result.reason = "shell_syntax_rejected";
  } else if (classification === "require_explicit_confirmation") {
    result.skipped = true;
    result.reason = "requires_explicit_confirmation";
  } else {
    // Unknown classification - be conservative and skip
    result.skipped = true;
    result.reason = "unknown_command";
    // A policy entry the operator wrote may have been refused as a runner entry: volunteer it.
    const refusedEntry = refusedEntryFor(command, policy);
    if (refusedEntry) {
      result.refusedEntry = refusedEntry;
      console.error(
        `[rks.exec] run_command policy entry refused: ${refusedEntry.tier} entry "${refusedEntry.entry}" never admits (${refusedEntry.reason}); skipped as unknown_command: ${command}`,
      );
    }
  }

  if (result.skipped) result.hint = skipHintFor(result, policy);

  return result;
}

/**
 * The reason-specific operator hint for a skipped run_command outcome. Each reason names the
 * remedy that can actually admit the command, and never one that cannot: shell syntax and the
 * built-in destructive veto are decided before any policy tier, so their hints do not send the
 * operator to the policy file. The confirmation source is decided by builtinVetoFor, the same
 * predicate classifyCommand uses.
 */
function skipHintFor(result, policy) {
  const cmd = String(result.command ?? "").trim();
  switch (result.reason) {
    case "shell_syntax_rejected":
      return (
        "run_command executes argv WITHOUT a shell, so shell syntax is never interpreted. Remove the unquoted " +
        "shell syntax (; & | $ ( ) { } < >, backtick, backslash, newline) or move the compound logic into a script " +
        "invoked as plain argv (e.g. node scripts/build.mjs)."
      );
    case "requires_explicit_confirmation": {
      const veto = builtinVetoFor(cmd);
      if (veto) {
        return (
          `The command hits the built-in destructive-command veto (verb "${veto.verb}", match "${veto.match}"). ` +
          "The veto is built in and policy-independent: no policy edit lifts it, and plan steps never run it."
        );
      }
      const words = argvWords(cmd);
      const entry = words
        ? (policy?.require_explicit_confirmation || []).find((p) => leadingWordsMatch(words, p))
        : undefined;
      return (
        `The command matches the require_explicit_confirmation entry "${entry ?? "(unknown)"}" under the top-level ` +
        `key command_policy in ${COMMAND_POLICY_RELATIVE_PATH}. That tier is a veto checked before both executing ` +
        "tiers, so adding the command to auto_execute does not admit it; it runs only if that entry is removed."
      );
    }
    case "requires_plan_approval":
      return (
        "The command is in the execute_with_plan_approval tier and the step ran without plan approval; " +
        "approve the plan before it is applied."
      );
    case "unknown_command":
    default: {
      let refused = "";
      if (result.refusedEntry) {
        const lead = ` The ${result.refusedEntry.tier} entry "${result.refusedEntry.entry}" matched this command but was `;
        refused = result.refusedEntry.reason === "runner_entry"
          ? `${lead}refused as a bare interpreter or script-runner entry, so it admits nothing.`
          : `${lead}refused because the runner's verb grammar (VERB_GRAMMAR, or an exact <interpreter> <script-path> pair) does not accept its shape, so it admits nothing.`;
      }
      return (
        "The command matches no executing tier of the run_command policy. To admit it, add an entry naming the " +
        "SPECIFIC script or subcommand (e.g. node tools/build.mjs, not bare node) to auto_execute (or " +
        `execute_with_plan_approval) under the top-level key command_policy in ${COMMAND_POLICY_RELATIVE_PATH}. ` +
        "auto_execute entries admit only the exact command listed, so a form with extra arguments must itself be listed. " +
        "Bare interpreter or script-runner entries (node, npm run, npx, bash and the like) are refused by the policy loader " +
        `and never admit a command.${refused}`
      );
    }
  }
}
