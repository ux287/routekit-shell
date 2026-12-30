/**
 * Test runner detection. backlog.feat.detect-project-test-runner
 *
 * Finds which test runner(s) a project uses by READING its files: dependencies, test scripts,
 * config files. It never starts a process and never loads a project file as code. The runner
 * list is data (test-runner-signs.json), so recognising a new runner is a data edit.
 *
 * "Supported" means rks can read each test's result. That flag comes from the signs file.
 * Nothing here is a setting: the stored record never writes testCommand.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readProjectCommand } from "../../../hooks/lib/project-command-reader.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const SIGNS_PATH = path.join(HERE, "test-runner-signs.json");
export const TEST_RUNNER_RECORD_REL = ".rks/state/test-runner.json";
export const DEFAULT_FOLDER_LIMIT = 25;
export const MAX_DEPTH = 3;

// Files rks itself seeds into a child (packages/cli/src/project/bootstrap.mjs VITEST_SEED_FILES).
// They are never a sign that the project uses vitest.
export const RKS_SEEDED_FILES = Object.freeze(["vitest.config.unit.mjs", "vitest.config.base.mjs"]);

const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "out", "coverage", "target", "vendor",
  "venv", "env", "__pycache__", "site-packages",
]);
const MANIFESTS = Object.freeze([
  "package.json", "pyproject.toml", "setup.cfg", "pytest.ini", "requirements.txt", "requirements-dev.txt",
]);
const PY_REQUIREMENT_FILES = Object.freeze(["requirements.txt", "requirements-dev.txt", "pyproject.toml"]);
const NPM_DEP_FIELDS = Object.freeze(["dependencies", "devDependencies"]);
const PLAIN_VERSION = /^\d+(\.\d+){0,2}$/;

/** Fixed wording for each kind of sign. The issue text uses ONLY these labels. */
export const SIGN_KINDS = Object.freeze({
  dependency: "listed in dependencies",
  devDependency: "listed in devDependencies",
  packageJsonKey: "has a config key in package.json",
  testScript: "named in a test script",
  configFile: "has its own config file",
  marker: "has a marker file",
  pythonConfig: "has a pytest section in a Python config file",
  pythonRequirement: "listed in a Python requirements or project file",
});

export function loadRunnerSigns(signsPath = SIGNS_PATH) {
  const parsed = JSON.parse(fs.readFileSync(signsPath, "utf8"));
  if (!parsed || !Array.isArray(parsed.runners)) {
    throw new Error("test-runner-signs.json: \"runners\" must be an array");
  }
  return parsed.runners;
}

/** The rks version from the shell's root package.json (same file preflight.mjs reads). */
export function readOwnRksVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(HERE, "../../../../package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function statInput(projectRoot, abs) {
  const st = fs.statSync(abs);
  return { path: toPosix(path.relative(projectRoot, abs)), size: st.size, mtimeMs: st.mtimeMs };
}

function readTracked(projectRoot, abs, inputs) {
  const text = fs.readFileSync(abs, "utf8");
  inputs.push(statInput(projectRoot, abs));
  return text;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when a script body names `word` as a command word (never matched inside another word). */
export function scriptNamesWord(body, word) {
  const pattern = word.trim().split(/\s+/).map(escapeRegExp).join("\\s+");
  return new RegExp(`(^|[\\s;&|(\"'=/])${pattern}($|[\\s;&|)\"'])`).test(body);
}

// Shell command separators: &&, ||, ;, |, a newline, and a lone & (background). An & that is part
// of a redirection (2>&1, >&2, &>file) is not a separator.
const SHELL_SEPARATOR = /&&|\|\||[;|\n]|(?<![<>])&(?!>)/;
// A redirection token (2>&1, >out.txt, 2>, &>log). A bare operator takes the next token as its target.
const REDIRECTION = /^(\d*|&)(>>?|<)(&?\d+)?/;
const BARE_REDIRECTION = /^(\d*|&)(>>?|<)$/;

/**
 * True when a script body runs one of `commands` (for example node or tsx, also by a path such as
 * ./node_modules/.bin/tsx) with the exact token `flag` (for example --test) as one of the command's
 * OWN options. The options end at the first positional argument (the script file: in
 * `node build.js --test`, --test goes to build.js, not to node) and at the next shell separator.
 * An option named in `valueOptions` (for example --import) takes the next token as its value, so
 * `node --import tsx --test` still matches. A flag that merely starts with `flag`
 * (--test-reporter=spec) does not count.
 */
export function scriptRunsCommandWithFlag(body, commands, flag, valueOptions = []) {
  if (typeof body !== "string" || !Array.isArray(commands) || typeof flag !== "string" || !flag) return false;
  const takesValue = new Set(Array.isArray(valueOptions) ? valueOptions : []);
  for (const segment of body.split(SHELL_SEPARATOR)) {
    const tokens = segment.split(/\s+/).map((t) => t.replace(/^[("']+|[)"']+$/g, "")).filter(Boolean);
    const at = tokens.findIndex((t) => commands.includes(t.split(/[\\/]/).pop()));
    if (at === -1) continue;
    for (let i = at + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === flag) return true;
      if (REDIRECTION.test(t)) {
        if (BARE_REDIRECTION.test(t)) i++;
        continue;
      }
      if (!t.startsWith("-")) break;
      if (takesValue.has(t)) i++;
    }
  }
  return false;
}

/** Plain folder names from the root .gitignore. Globs and negations are skipped: no git process may run. */
function readIgnoredDirNames(projectRoot) {
  const names = new Set();
  let text;
  try {
    text = fs.readFileSync(path.join(projectRoot, ".gitignore"), "utf8");
  } catch {
    return names;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!") || /[*?[\]]/.test(line)) continue;
    const name = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (name && !name.includes("/")) names.add(name);
  }
  return names;
}

/**
 * The files whose presence makes a folder a candidate: the manifests, tox.ini, and every runner's
 * own config files from the signs file. The config files rks seeds (RKS_SEEDED_FILES) are left out,
 * the same way detectFolder never counts them as a sign.
 */
export function folderMarkerFiles(runners) {
  const markers = new Set([...MANIFESTS, "tox.ini"]);
  for (const runner of runners || []) {
    for (const file of runner.configFiles || []) if (!RKS_SEEDED_FILES.includes(file)) markers.add(file);
  }
  return [...markers];
}

/** The root (always) plus each folder, up to maxDepth, that holds its own manifest or runner config file. */
export function findCandidateFolders(projectRoot, { folderLimit = DEFAULT_FOLDER_LIMIT, maxDepth = MAX_DEPTH, signs = null } = {}) {
  const markers = folderMarkerFiles(signs || loadRunnerSigns());
  const ignored = readIgnoredDirNames(projectRoot);
  const folders = ["."];
  const queue = [{ rel: ".", depth: 0 }];
  while (queue.length > 0) {
    const { rel, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    let entries;
    try {
      entries = fs.readdirSync(path.join(projectRoot, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      // Dirent.isDirectory() is false for a symlink, so links are never followed.
      if (!e.isDirectory()) continue;
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name) || ignored.has(e.name)) continue;
      const childRel = rel === "." ? e.name : `${rel}/${e.name}`;
      // A folder holding only a runner config file or tox.ini counts against folderLimit like a manifest folder.
      if (markers.some((m) => fs.existsSync(path.join(projectRoot, childRel, m)))) {
        if (folders.length >= folderLimit) return { folders, truncated: true };
        folders.push(childRel);
      }
      queue.push({ rel: childRel, depth: depth + 1 });
    }
  }
  return { folders, truncated: false };
}

function requirementNames(text, file) {
  const names = new Set();
  if (file === "pyproject.toml") {
    for (const m of text.matchAll(/["']([A-Za-z0-9_.-]+)\s*(?:[<>=!~;\[][^"']*)?["']/g)) names.add(m[1].toLowerCase());
    let inDeps = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("[")) {
        inDeps = /dependencies/.test(line);
        continue;
      }
      const m = inDeps && /^([A-Za-z0-9_.-]+)\s*=/.exec(line);
      if (m) names.add(m[1].toLowerCase());
    }
    return names;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z0-9_.-]+)/.exec(line);
    if (m && !line.startsWith("-")) names.add(m[1].toLowerCase());
  }
  return names;
}

function detectFolder(projectRoot, rel, runners, inputs) {
  const dir = path.join(projectRoot, rel);
  const found = new Map();
  const problems = [];
  const add = (runner, kind, detail, version = null) => {
    let entry = found.get(runner.name);
    if (!entry) {
      entry = { name: runner.name, supported: runner.supported === true, version: null, signs: [] };
      found.set(runner.name, entry);
    }
    if (version && !entry.version) entry.version = version;
    if (!entry.signs.some((s) => s.kind === kind && s.detail === detail)) entry.signs.push({ kind, detail });
  };
  const texts = new Map();
  const readOptional = (name) => {
    if (texts.has(name)) return texts.get(name);
    const abs = path.join(dir, name);
    let text = null;
    if (fs.existsSync(abs)) {
      try {
        text = readTracked(projectRoot, abs, inputs);
      } catch (err) {
        problems.push({ file: name, reason: err?.message || String(err) });
      }
    }
    texts.set(name, text);
    return text;
  };

  // package.json: dependencies, config keys, test scripts. A manifest that does not parse is BROKEN.
  const pkgText = readOptional("package.json");
  let pkg = null;
  if (pkgText !== null) {
    try {
      const parsed = JSON.parse(pkgText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
      pkg = parsed;
    } catch (err) {
      problems.push({ file: "package.json", reason: err?.message || String(err) });
    }
  }
  for (const runner of runners) {
    if (pkg) {
      for (const field of NPM_DEP_FIELDS) {
        const deps = pkg[field];
        if (!deps || typeof deps !== "object") continue;
        for (const name of runner.packages || []) {
          if (!Object.prototype.hasOwnProperty.call(deps, name)) continue;
          const raw = typeof deps[name] === "string" ? deps[name].trim() : "";
          add(runner, field === "devDependencies" ? "devDependency" : "dependency", `${name} in ${field}`, PLAIN_VERSION.test(raw) ? raw : null);
        }
      }
      for (const key of runner.packageJsonKeys || []) {
        if (Object.prototype.hasOwnProperty.call(pkg, key)) add(runner, "packageJsonKey", `"${key}" key in package.json`);
      }
      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      for (const [scriptName, body] of Object.entries(scripts)) {
        if (!/^test(:|$)/.test(scriptName) || typeof body !== "string") continue;
        for (const word of runner.scriptWords || []) {
          // The detail names the script, never its text.
          if (scriptNamesWord(body, word)) add(runner, "testScript", `script "${scriptName}"`);
        }
        for (const { commands, flag, valueOptions } of runner.scriptCommandFlags || []) {
          if (scriptRunsCommandWithFlag(body, commands, flag, valueOptions)) add(runner, "testScript", `script "${scriptName}"`);
        }
      }
    }
    for (const file of runner.configFiles || []) {
      if (RKS_SEEDED_FILES.includes(file)) continue;
      const abs = path.join(dir, file);
      if (fs.existsSync(abs)) {
        inputs.push(statInput(projectRoot, abs));
        add(runner, "configFile", file);
      }
    }
    for (const file of runner.markerFiles || []) {
      const abs = path.join(dir, file);
      if (fs.existsSync(abs)) {
        inputs.push(statInput(projectRoot, abs));
        add(runner, "marker", file);
      }
    }
    for (const { file, header } of runner.pythonSections || []) {
      const text = readOptional(file);
      if (text && text.split(/\r?\n/).some((l) => l.trim() === header)) add(runner, "pythonConfig", `${header} in ${file}`);
    }
    for (const name of runner.pythonPackages || []) {
      for (const file of PY_REQUIREMENT_FILES) {
        const text = readOptional(file);
        if (text && requirementNames(text, file).has(name)) add(runner, "pythonRequirement", `${name} in ${file}`);
      }
    }
  }

  const runnersFound = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  let outcome;
  if (problems.length > 0) outcome = "broken";
  else if (runnersFound.length === 0) outcome = "none";
  else if (runnersFound.length > 1) outcome = "several";
  else outcome = runnersFound[0].supported ? "supported" : "unsupported";
  return { folder: rel, outcome, runners: runnersFound, problems };
}

function describeConfigured(projectRoot, key) {
  const { command, ignored } = readProjectCommand(projectRoot, key);
  if (command) return { state: "set", cmd: command.cmd, args: command.args };
  if (ignored) return { state: ignored.reason === "unreadable" ? "unreadable" : "malformed", reason: ignored.reason };
  return { state: "missing" };
}

/**
 * Text of the local issue note routekit doctor records for an unsupported runner (under
 * notes/issues.* in the rks repo; backlog.feat.local-issue-notes). rks sends nothing.
 * Holds ONLY: the runner name (from the signs file), a plain version number, the fixed
 * SIGN_KINDS labels, and the rks version. Never a path, file content, script text or name.
 */
export function buildIssueText(runner, rksVersion) {
  const kinds = [...new Set((runner.signs || []).map((s) => SIGN_KINDS[s.kind]).filter(Boolean))];
  return [
    `Title: Support the ${runner.name} test runner`,
    "",
    `rks found the ${runner.name} test runner but cannot read its test results yet.`,
    "",
    `- Runner: ${runner.name}`,
    `- Runner version: ${runner.version || "not stated as a plain version"}`,
    `- How it was found: ${kinds.join("; ") || "unknown"}`,
    `- rks version: ${rksVersion || "unknown"}`,
  ].join("\n");
}

/** Detect every folder's runner(s). Throws only on a missing projectRoot or an unreadable signs file. */
export function detectTestRunners(projectRoot, { signs = null, folderLimit = DEFAULT_FOLDER_LIMIT, maxDepth = MAX_DEPTH, rksVersion, now = () => new Date() } = {}) {
  if (typeof projectRoot !== "string" || !projectRoot) throw new Error("projectRoot is required");
  const runners = signs || loadRunnerSigns();
  const version = rksVersion === undefined ? readOwnRksVersion() : rksVersion;
  const inputs = [];
  const { folders, truncated } = findCandidateFolders(projectRoot, { folderLimit, maxDepth, signs: runners });
  const results = folders.map((rel) => detectFolder(projectRoot, rel, runners, inputs));
  for (const f of results) {
    for (const r of f.runners) if (!r.supported) r.issueText = buildIssueText(r, version);
  }
  const projectJsonAbs = path.join(projectRoot, ".rks", "project.json");
  if (fs.existsSync(projectJsonAbs)) inputs.push(statInput(projectRoot, projectJsonAbs));
  const configured = {
    testCommand: describeConfigured(projectRoot, "testCommand"),
    commitTestCommand: describeConfigured(projectRoot, "commitTestCommand"),
  };
  // What .rks/project.json DECLARES. Not a claim about which command exec runs: exec resolves its
  // own command, and the full-suite gate's command override can win over testCommand.
  const declared = configured.testCommand.state === "set"
    ? { source: "testCommand", cmd: configured.testCommand.cmd, args: configured.testCommand.args }
    : null;
  const seen = new Set();
  const uniqueInputs = inputs.filter((i) => (seen.has(i.path) ? false : seen.add(i.path)));
  return { version: 1, checkedAt: now().toISOString(), rksVersion: version, folders: results, truncated, folderLimit, maxDepth, configured, declared, inputs: uniqueInputs };
}

/** Human lines for a result: one per folder, plus the configured commands. */
export function describeTestRunnerResult(result) {
  const lines = [];
  const tc = result.configured.testCommand;
  if (result.declared) lines.push(`testCommand is declared in .rks/project.json: ${[result.declared.cmd, ...result.declared.args].join(" ")}`);
  else if (tc.state !== "missing") lines.push(`testCommand is ${tc.state} (${tc.reason}), so it is not used`);
  for (const f of result.folders) {
    const where = f.folder === "." ? "project root" : f.folder;
    const names = f.runners.map((r) => r.name).join(", ");
    if (f.outcome === "supported") {
      const r = f.runners[0];
      lines.push(`${where}: ${r.name} (supported), found by ${r.signs.map((s) => s.detail).join("; ")}`);
    } else if (f.outcome === "unsupported") {
      const r = f.runners[0];
      lines.push(`${where}: ${r.name} found, but rks cannot read its test results yet. routekit doctor records it as a local issue note under notes/issues.* in the rks repo. rks sends nothing.`);
    } else if (f.outcome === "several") {
      // The testCommand advice is dropped when testCommand is already declared (line above).
      lines.push(`${where}: several test runners found (${names}). None was picked.${result.declared ? "" : " Set testCommand in .rks/project.json to choose."}`);
    } else if (f.outcome === "broken") {
      const why = f.problems.map((p) => `${p.file} could not be read (${p.reason})`).join("; ");
      lines.push(`${where}: ${why}${names ? `; also found: ${names}` : ""}. No runner was picked.`);
    } else {
      lines.push(`${where}: no test runner found.${result.declared ? "" : " Set testCommand in .rks/project.json."}`);
    }
    // Every unsupported runner in a several or broken folder gets the reporting instruction too
    // (the unsupported outcome's own line already carries it).
    if (f.outcome === "several" || f.outcome === "broken") {
      for (const r of f.runners) {
        if (!r.supported) lines.push(`${where}: ${r.name} is not supported yet. routekit doctor records it as a local issue note under notes/issues.* in the rks repo. rks sends nothing.`);
      }
    }
  }
  const ct = result.configured.commitTestCommand;
  lines.push(ct.state === "set" ? "commitTestCommand is set" : `commitTestCommand is ${ct.state}${ct.reason ? ` (${ct.reason})` : ""}`);
  if (result.truncated) lines.push(`Stopped after ${result.folderLimit} folders. Other folders were not checked.`);
  return lines;
}

export function writeTestRunnerRecord(projectRoot, result, { rename = fs.renameSync } = {}) {
  const abs = path.join(projectRoot, TEST_RUNNER_RECORD_REL);
  const tmp = `${abs}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + "\n");
    rename(tmp, abs);
    return { written: fs.existsSync(abs), path: TEST_RUNNER_RECORD_REL };
  } catch (err) {
    // Never leave the temporary file behind (a failed rename would otherwise strand it).
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    return { written: false, path: TEST_RUNNER_RECORD_REL, error: err?.message || String(err) };
  }
}

/**
 * The issue texts of every unsupported runner in a result, one entry per runner per folder:
 * { folder, runner, text }. Callers that print a result's lines print these after them, so the
 * reporting line always has the text beside it. A null or malformed result gives [].
 */
export function listIssueTexts(result) {
  const out = [];
  for (const f of Array.isArray(result?.folders) ? result.folders : []) {
    for (const r of Array.isArray(f?.runners) ? f.runners : []) {
      if (r && r.supported === false && typeof r.issueText === "string") out.push({ folder: f.folder, runner: r.name, text: r.issueText });
    }
  }
  return out;
}

export const UNSUPPORTED_RUNNER_ISSUE_CATEGORY = "test-runner-unsupported";

/**
 * One IssueReport ({ issueKey, category, title, body }) per unsupported runner NAME in a result,
 * deduplicated across folders (first folder wins). issueKey is
 * `test-runner-unsupported:<lowercased name>`, so runner version and folder are not part of the
 * identity: one local issue note per runner. body is the runner's issueText, which by
 * buildIssueText's contract holds no path, file content, script text or project name.
 * backlog.feat.local-issue-notes. A null or malformed result gives [].
 */
export function listIssueReports(result) {
  const out = [];
  const seen = new Set();
  for (const it of listIssueTexts(result)) {
    if (typeof it.runner !== "string" || !it.runner) continue;
    const issueKey = `${UNSUPPORTED_RUNNER_ISSUE_CATEGORY}:${it.runner.toLowerCase()}`;
    if (seen.has(issueKey)) continue;
    seen.add(issueKey);
    out.push({ issueKey, category: UNSUPPORTED_RUNNER_ISSUE_CATEGORY, title: `Support the ${it.runner} test runner`, body: it.text });
  }
  return out;
}

/**
 * Read the stored record. A missing record means "not checked yet", never "none found".
 * status: not_checked | unreadable (the record cannot be judged) | current | out_of_date (changed
 * names each file that changed, vanished or is new) | check_failed (the record parsed, but the scan
 * for new input files threw; changed lists only recorded inputs that changed).
 */
export function readTestRunnerRecord(projectRoot) {
  const abs = path.join(projectRoot, TEST_RUNNER_RECORD_REL);
  if (!fs.existsSync(abs)) return { status: "not_checked", record: null, changed: [] };
  let record;
  try {
    record = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (err) {
    return { status: "unreadable", record: null, changed: [], error: err?.message || String(err) };
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    const kind = record === null ? "null" : Array.isArray(record) ? "an array" : `a ${typeof record}`;
    return { status: "unreadable", record: null, changed: [], error: `the record is ${kind}, not a JSON object` };
  }
  // The scan for new inputs must use the limit the record was detected with. Without it the scan
  // could read folders the detection never read, so the record is not judged at all.
  if (typeof record.folderLimit !== "number" || !Number.isInteger(record.folderLimit) || record.folderLimit < 1) {
    return { status: "unreadable", record: null, changed: [], error: "the record has no numeric folderLimit, so new input files cannot be checked against it" };
  }
  const changed = [];
  const recorded = new Set();
  for (const input of Array.isArray(record.inputs) ? record.inputs : []) {
    if (typeof input?.path !== "string" || input.path.startsWith("..") || path.isAbsolute(input.path)) continue;
    recorded.add(input.path);
    try {
      const st = fs.statSync(path.join(projectRoot, input.path));
      if (st.size !== input.size || st.mtimeMs !== input.mtimeMs) changed.push(input.path);
    } catch {
      changed.push(input.path);
    }
  }
  // Files that detection would read now but the record did not (a new config file, marker file or
  // subfolder manifest). Found by running detection again with the record's own folderLimit and
  // maxDepth, so the walk, markers and exclusions match the ones that wrote the record. It uses the
  // CURRENT signs file: if a newer rks reads more files, the record really is out of date.
  // A record written before maxDepth was stored was detected with the default MAX_DEPTH (no caller
  // passed another depth); that assumption is said in `assumed`, never made silently.
  const assumed = [];
  let maxDepth = record.maxDepth;
  if (maxDepth === undefined) {
    maxDepth = MAX_DEPTH;
    assumed.push(`maxDepth ${MAX_DEPTH} (the record does not store it)`);
  } else if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    return { status: "unreadable", record: null, changed: [], error: "the record's maxDepth is not a whole number, so new input files cannot be checked against it" };
  }
  const extra = assumed.length > 0 ? { assumed } : {};
  let now;
  try {
    now = detectTestRunners(projectRoot, { folderLimit: record.folderLimit, maxDepth, rksVersion: null });
  } catch (err) {
    // The record itself is fine; only the scan for new files failed. A recorded input that already
    // changed proves the record out of date, so that status wins and the error rides along.
    const error = `new input files could not be checked: ${err?.message || String(err)}`;
    return { status: changed.length > 0 ? "out_of_date" : "check_failed", record, changed, error, ...extra };
  }
  for (const input of now.inputs) {
    if (!recorded.has(input.path) && !changed.includes(input.path)) changed.push(input.path);
  }
  return { status: changed.length > 0 ? "out_of_date" : "current", record, changed, ...extra };
}

/** Detect, store (unless write is false), describe. Never throws: a failure is in the result. */
export function detectAndStoreTestRunner(projectRoot, { write = true, detect = detectTestRunners, store = writeTestRunnerRecord } = {}) {
  try {
    const result = detect(projectRoot);
    const stored = write ? store(projectRoot, result) : { written: false, reason: "not_requested" };
    const lines = describeTestRunnerResult(result);
    if (write && !stored.written) lines.push(`The test runner result was not stored: ${stored.error || "unknown reason"}`);
    return { ok: true, result, stored, lines, issueTexts: listIssueTexts(result), error: null };
  } catch (err) {
    const error = err?.message || String(err);
    return { ok: false, result: null, stored: { written: false, reason: "detection_failed" }, lines: [`Test runner detection failed: ${error}`], issueTexts: [], error };
  }
}

/** The rks_preflight row. Advisory: it never makes preflight fail. */
export function buildTestRunnerCheck({ projectRoot, write = true, run = detectAndStoreTestRunner } = {}) {
  const outcome = run(projectRoot, { write });
  if (!outcome.ok) {
    return { name: "test_runner", passed: false, advisory: true, detail: outcome.lines.join(" | "), hint: "Test runner detection could not run. Set testCommand in .rks/project.json.", testRunner: null, stored: outcome.stored };
  }
  const r = outcome.result;
  const withRunner = r.folders.filter((f) => f.outcome !== "none");
  // A broken folder fails the row even when testCommand is declared: declaring a command does not
  // make an unreadable manifest readable.
  const broken = r.folders.filter((f) => f.outcome === "broken");
  const passed = broken.length === 0 && (r.declared !== null || (withRunner.length > 0 && withRunner.every((f) => f.outcome === "supported")));
  // A broken folder is fixed by repairing the file, not by setting testCommand, so its hint names the file.
  const brokenFiles = broken.flatMap((f) => f.problems.map((p) => (f.folder === "." ? p.file : `${f.folder}/${p.file}`)));
  const hint = passed
    ? null
    : brokenFiles.length > 0
      ? `Fix the file(s) that could not be read: ${brokenFiles.join(", ")}. See testRunner for details.`
      : "Set testCommand in .rks/project.json, or see testRunner for what was found.";
  return {
    name: "test_runner",
    passed,
    advisory: true,
    detail: outcome.lines.join(" | "),
    hint,
    testRunner: r,
    stored: outcome.stored,
  };
}
