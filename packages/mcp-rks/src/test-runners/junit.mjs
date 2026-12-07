/**
 * Generic JUnit XML adapter (backlog.feat.junit-xml-test-results). Selected by the project setting
 * `testResults.junitReport` in .rks/project.json, never by argv, and never added to RUNNER_ADAPTERS.
 *
 * The configured report is READ-ONLY to rks: this module stats and reads it, and never writes,
 * creates, truncates or deletes it or its directory. Every failure yields an unavailable record
 * with a named reason, never a throw and never a pass.
 */
import fs from "fs";
import path from "path";
import { UNAVAILABLE } from "../exec/test-results.mjs";

/** Parse limits: a report over either is unavailable, never a pass. */
export const MAX_REPORT_BYTES = 8 * 1024 * 1024;
export const MAX_REPORT_DEPTH = 64;

export const REASONS = Object.freeze({
  settingInvalid: "junit_report_setting_invalid",
  outside: "junit_report_outside_project",
  missing: "junit_report_missing",
  stale: "junit_report_stale",
  tooLarge: "junit_report_too_large",
  tooDeep: "junit_report_too_deep",
  doctype: "junit_report_doctype_refused",
  unparseable: "junit_report_unparseable",
  malformed: "junit_report_malformed",
  inconsistent: "junit_report_inconsistent",
});

const unavailable = (reason) => ({ ...UNAVAILABLE(reason), runner: "junit" });

/**
 * Contain the configured report path inside the project root. Read-only: never creates anything.
 * Returns { setting, path } or { setting, refused }. The nearest ancestor that exists as a directory
 * entry (lstat, so a dangling symlink counts as existing) is realpath'd, so an in-project symlink
 * pointing outside is refused. A symlink whose target cannot be realpath'd (dangling, or a loop),
 * at the leaf or any component, is refused: its eventual target cannot be proven inside the root.
 */
export function resolveJunitReport(projectRoot, setting) {
  if (typeof setting !== "string" || setting.trim() === "" || setting.includes("\0")) {
    return { setting, refused: REASONS.settingInvalid };
  }
  try {
    const rootReal = fs.realpathSync(projectRoot);
    let existing = path.resolve(projectRoot, setting);
    const rest = [];
    for (;;) {
      try {
        fs.lstatSync(existing);
        break;
      } catch (err) {
        if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) return { setting, refused: REASONS.outside };
      }
      const parent = path.dirname(existing);
      if (parent === existing) return { setting, refused: REASONS.outside };
      rest.unshift(path.basename(existing));
      existing = parent;
    }
    // realpathSync throws for a dangling symlink: the catch below refuses it as outside.
    const real = path.join(fs.realpathSync(existing), ...rest);
    const rel = path.relative(rootReal, real);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return { setting, refused: REASONS.outside };
    }
    return { setting, path: real };
  } catch {
    return { setting, refused: REASONS.outside };
  }
}

/**
 * Pre-spawn snapshot of the contained report, taken by spawnTestRun immediately before spawnSync.
 * Read-only: a stat, never a create or delete. Returns null for a refused or invalid junitReport.
 */
export function snapshotJunitReport(junitReport) {
  if (!junitReport || junitReport.refused || typeof junitReport.path !== "string") return null;
  try {
    const st = fs.statSync(junitReport.path);
    return { absent: false, mtimeMs: st.mtimeMs, ino: st.ino, size: st.size };
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return { absent: true };
    return { absent: false, unreadable: true };
  }
}

/** Fresh only when the report was absent before spawn, or its mtimeMs, ino or size changed. No snapshot is stale. */
export function isFreshSince(before, stat) {
  if (!before || typeof before !== "object" || before.unreadable) return false;
  if (before.absent === true) return true;
  return before.mtimeMs !== stat.mtimeMs || before.ino !== stat.ino || before.size !== stat.size;
}

// ── Minimal read-only XML parser ────────────────────────────────────

class JunitParseError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const fail = (reason = REASONS.unparseable) => {
  throw new JunitParseError(reason);
};

const PREDEFINED = Object.freeze({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" });
const NAME_START = /[A-Za-z_:]/;
const NAME_CHAR = /[A-Za-z0-9_:.\-]/;
const WS = /[ \t\r\n]/;

function decodeCodePoint(ref) {
  const cp = /^#x[0-9a-fA-F]{1,6}$/.test(ref) ? parseInt(ref.slice(2), 16) : /^#[0-9]{1,7}$/.test(ref) ? parseInt(ref.slice(1), 10) : NaN;
  if (!Number.isInteger(cp)) fail();
  const allowed = cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);
  if (!allowed) fail();
  return String.fromCodePoint(cp);
}

/** Decode the five predefined entities and numeric references; any other `&` is unparseable. */
function decodeText(s) {
  if (!s.includes("&")) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const amp = s.indexOf("&", i);
    if (amp === -1) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, amp);
    const semi = s.indexOf(";", amp + 1);
    if (semi === -1 || semi - amp > 12) fail();
    const ref = s.slice(amp + 1, semi);
    if (Object.prototype.hasOwnProperty.call(PREDEFINED, ref)) out += PREDEFINED[ref];
    else if (ref.startsWith("#")) out += decodeCodePoint(ref);
    else fail();
    i = semi + 1;
  }
  return out;
}

/** Parse the document into a tree of { name, attrs, children } elements. Throws JunitParseError. */
function parseTree(text) {
  const n = text.length;
  let i = 0;
  let root = null;
  let rootClosed = false;
  const stack = [];

  const readName = () => {
    if (i >= n || !NAME_START.test(text[i])) fail();
    const start = i;
    i += 1;
    while (i < n && NAME_CHAR.test(text[i])) i += 1;
    return text.slice(start, i);
  };
  const skipWs = () => {
    const start = i;
    while (i < n && WS.test(text[i])) i += 1;
    return i > start;
  };
  const skipPast = (marker, from) => {
    const end = text.indexOf(marker, from);
    if (end === -1) fail();
    i = end + marker.length;
  };

  while (i < n) {
    if (text[i] !== "<") {
      const next = text.indexOf("<", i);
      const end = next === -1 ? n : next;
      const chunk = text.slice(i, end);
      if (stack.length === 0) {
        if (chunk.trim() !== "") fail();
      } else {
        decodeText(chunk);
      }
      i = end;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      skipPast("-->", i + 4);
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      if (stack.length === 0) fail();
      skipPast("]]>", i + 9);
      continue;
    }
    if (text.startsWith("<?", i)) {
      skipPast("?>", i + 2);
      continue;
    }
    if (text.startsWith("<!", i)) fail();
    if (text.startsWith("</", i)) {
      i += 2;
      const name = readName();
      skipWs();
      if (text[i] !== ">") fail();
      i += 1;
      const open = stack.pop();
      if (!open || open.name !== name) fail();
      if (stack.length === 0) rootClosed = true;
      continue;
    }

    // Start tag.
    i += 1;
    const name = readName();
    if (stack.length === 0 && (root || rootClosed)) fail();
    const node = { name, attrs: Object.create(null), children: [] };
    let selfClosing = false;
    for (;;) {
      const hadWs = skipWs();
      if (i >= n) fail();
      if (text.startsWith("/>", i)) {
        selfClosing = true;
        i += 2;
        break;
      }
      if (text[i] === ">") {
        i += 1;
        break;
      }
      if (!hadWs) fail();
      const attr = readName();
      skipWs();
      if (text[i] !== "=") fail();
      i += 1;
      skipWs();
      const quote = text[i];
      if (quote !== '"' && quote !== "'") fail();
      const close = text.indexOf(quote, i + 1);
      if (close === -1) fail();
      const raw = text.slice(i + 1, close);
      if (raw.includes("<")) fail();
      if (Object.prototype.hasOwnProperty.call(node.attrs, attr)) fail();
      node.attrs[attr] = decodeText(raw);
      i = close + 1;
    }
    if (stack.length + 1 > MAX_REPORT_DEPTH) fail(REASONS.tooDeep);
    if (stack.length === 0) root = node;
    else stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
    else if (stack.length === 0) rootClosed = true;
  }

  if (!root || stack.length > 0) fail();
  return root;
}

const COUNT_ATTRS = Object.freeze({ tests: "tests", failures: "failures", errors: "errors", skipped: "skipped" });

/** Walk the tree in document order, collecting testcases and checking every testsuite's totals. */
function walk(node, testcases) {
  if (node.name === "testcase") {
    const has = (child) => node.children.some((c) => c.name === child);
    const failure = has("failure");
    const error = has("error");
    const skipped = has("skipped");
    const name = node.attrs.name;
    const owner = typeof node.attrs.file === "string" && node.attrs.file !== "" ? node.attrs.file : node.attrs.classname;
    if (typeof name !== "string" || name === "" || typeof owner !== "string" || owner === "") fail(REASONS.malformed);
    const status = failure || error ? "failed" : skipped ? "skipped" : "passed";
    testcases.push({ id: `${owner} > ${name}`, status });
    return { tests: 1, failures: failure ? 1 : 0, errors: error ? 1 : 0, skipped: skipped ? 1 : 0 };
  }
  const totals = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  for (const child of node.children) {
    const sub = walk(child, testcases);
    for (const k of Object.keys(totals)) totals[k] += sub[k];
  }
  if (node.name === "testsuite") {
    for (const [key, attr] of Object.entries(COUNT_ATTRS)) {
      const v = node.attrs[attr];
      if (typeof v === "string" && /^\s*\d+\s*$/.test(v) && Number(v) !== totals[key]) fail(REASONS.inconsistent);
    }
  }
  return totals;
}

const uniq = (ids) => [...new Set(ids)];

/**
 * Minimal read-only JUnit XML parser. Any `<!DOCTYPE` or `<!ENTITY` is refused before parsing, so
 * nothing it names is ever read. Returns an available testResults record (runner junit) carrying
 * passed / failed / skipped id lists and the raw, never de-duplicated `assertions` list.
 */
export function parseJunitXml(text) {
  if (typeof text !== "string") return unavailable(REASONS.unparseable);
  // Deliberately over the whole text: a DOCTYPE/ENTITY is refused even inside CDATA or a comment.
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return unavailable(REASONS.doctype);
  try {
    const root = parseTree(text);
    if (root.name !== "testsuites" && root.name !== "testsuite") return unavailable(REASONS.malformed);
    const testcases = [];
    walk(root, testcases);
    const failing = uniq(testcases.filter((t) => t.status === "failed").map((t) => t.id));
    const passed = uniq(testcases.filter((t) => t.status === "passed").map((t) => t.id)).filter((id) => !failing.includes(id));
    const skippedAll = testcases.filter((t) => t.status === "skipped").map((t) => t.id);
    const skipped = uniq(skippedAll).filter((id) => !failing.includes(id));
    return {
      available: true,
      runner: "junit",
      source: "junit-xml",
      passed,
      failed: failing,
      error: [],
      failing,
      xfailed: [],
      xpassed: [],
      skipped,
      skippedCount: skippedAll.length,
      deselectedCount: 0,
      assertions: testcases.map((t) => ({ id: t.id, status: t.status })),
    };
  } catch (err) {
    if (err instanceof JunitParseError) return unavailable(err.reason);
    return unavailable(REASONS.unparseable);
  }
}

/** Generic JUnit XML adapter: selected by the project setting, never by argv; adds no flags. */
export default Object.freeze({
  id: "junit",
  argvTokens: Object.freeze([]),
  writesReport: false,
  collectionArgs() {
    return [];
  },
  // Never consulted: when junitReport is set, spawnTestRun asks adapterFor(cmd, args) for zero-selection.
  isZeroSelection() {
    return false;
  },
  collect({ projectRoot, junitReport } = {}) {
    if (!junitReport || typeof junitReport !== "object") return unavailable(REASONS.settingInvalid);
    if (junitReport.refused) return unavailable(junitReport.refused);
    const again = resolveJunitReport(projectRoot, junitReport.setting);
    if (again.refused || again.path !== junitReport.path) return unavailable(again.refused || REASONS.outside);
    let stat;
    try {
      stat = fs.statSync(again.path);
    } catch {
      return unavailable(REASONS.missing);
    }
    if (!stat.isFile()) return unavailable(REASONS.missing);
    if (!isFreshSince(junitReport.before, stat)) return unavailable(REASONS.stale);
    if (stat.size > MAX_REPORT_BYTES) return unavailable(REASONS.tooLarge);
    let text;
    try {
      text = fs.readFileSync(again.path, "utf8");
    } catch {
      return unavailable(REASONS.missing);
    }
    return parseJunitXml(text);
  },
});
