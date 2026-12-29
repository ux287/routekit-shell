/**
 * Local issue notes. backlog.feat.local-issue-notes
 *
 * rks records reportable issues as Dendron notes under notes/issues.* and sends nothing.
 * Dependency-light on purpose: node:fs and node:path only. Committing is injected, so a future
 * issues package (backlog.feat.issues-package-tracker-adapters) can absorb this module.
 *
 * Naming: issues.<YYYY>.<MM>.<DD>.<slug>.md, date of first report (local date from `now`), slug
 * from the title. A name already taken by a different key gets -2, -3, ... If the wx write loses a
 * race (EEXIST), find runs again first: a note for the same key means dedup, otherwise the next
 * suffix is tried, up to MAX_WRITE_ATTEMPTS names.
 * Dedup: find scans every issues.*.md in notesDir and matches the frontmatter issueKey, so a note
 * the user renamed or re-statused within the issues.* namespace still counts. A match writes
 * nothing and commits nothing. rks writes `status` only at creation; triage is by hand.
 * Privacy: the note holds the report's title, category, key and body only. Never notesDir, a
 * project id or any other caller-side path.
 *
 * @typedef {{ issueKey: string, category: string, title: string, body: string }} IssueReport
 * @typedef {{ noteName: string, notePath: string, status: string }} IssueNoteRef
 * @typedef {{ find(issueKey: string): IssueNoteRef | null, record(report: IssueReport): Promise<object> }} IssueStore
 */
import fs from "node:fs";
import path from "node:path";

export const ISSUE_NOTE_PREFIX = "issues.";
export const ISSUE_STATUSES = Object.freeze(["open", "triaged", "filed", "closed", "wontfix"]);
const SLUG_MAX = 60;
/** How many candidate names record() tries when the wx write keeps hitting EEXIST. */
export const MAX_WRITE_ATTEMPTS = 20;

export function issueNoteName(title, date) {
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SLUG_MAX).replace(/-+$/g, "") || "issue";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${ISSUE_NOTE_PREFIX}${y}.${m}.${d}.${slug}`;
}

/** A backtick fence longer than any backtick run in the body, so the body cannot close it early. */
function fenceFor(body) {
  const longest = Math.max(0, ...(String(body).match(/`+/g) || []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

export function renderIssueNote({ id, report, nowMs }) {
  const q = (v) => JSON.stringify(String(v));
  const fence = fenceFor(report.body);
  return [
    "---",
    `id: ${q(id)}`,
    `title: ${q(report.title)}`,
    `desc: ${q(`Local issue note (${report.category}). rks sends nothing.`)}`,
    `created: ${nowMs}`,
    `updated: ${nowMs}`,
    `status: "open"`,
    `issueKey: ${q(report.issueKey)}`,
    `category: ${q(report.category)}`,
    "---",
    "",
    `# ${String(report.title).replace(/[\r\n]+/g, " ")}`, // the heading stays one line; frontmatter keeps the title verbatim
    "",
    `${fence}text`,
    report.body,
    fence,
    "",
    "## Triage",
    "",
  ].join("\n");
}

function frontmatterBlock(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return fm ? fm[1].split(/\r?\n/) : null;
}

function readField(lines, key) {
  const line = lines.find((l) => l.startsWith(`${key}:`));
  if (!line) return null;
  const raw = line.slice(key.length + 1).trim();
  if (raw.startsWith("\"")) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1).replace(/''/g, "'");
  return raw;
}

export function readIssueKey(text) {
  const lines = frontmatterBlock(String(text));
  if (!lines) return null;
  const key = readField(lines, "issueKey");
  return typeof key === "string" && key ? key : null;
}

function readStatus(text) {
  const lines = frontmatterBlock(String(text));
  const status = lines ? readField(lines, "status") : null;
  return typeof status === "string" && status ? status : "unknown";
}

function validateReport(report) {
  for (const field of ["issueKey", "category", "title", "body"]) {
    if (!report || typeof report[field] !== "string" || (field !== "body" && !report[field])) {
      return `report.${field} must be a non-empty string`;
    }
  }
  return null;
}

/** @returns {IssueStore} */
export function createLocalNoteIssueStore({ notesDir, commit = null, now = () => new Date() } = {}) {
  if (!notesDir) throw new Error("notesDir is required");
  const dir = path.resolve(notesDir);

  function issueFiles() {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    return names.filter((f) => f.startsWith(ISSUE_NOTE_PREFIX) && f.endsWith(".md")).sort();
  }

  function find(issueKey) {
    if (typeof issueKey !== "string" || !issueKey) return null;
    for (const file of issueFiles()) {
      const notePath = path.join(dir, file);
      let text;
      try {
        text = fs.readFileSync(notePath, "utf8");
      } catch {
        continue; // a directory or unreadable file named issues.*.md is not a note
      }
      if (readIssueKey(text) === issueKey) {
        return { noteName: file.slice(0, -".md".length), notePath, status: readStatus(text) };
      }
    }
    return null;
  }

  async function record(report) {
    const invalid = validateReport(report);
    if (invalid) throw new Error(invalid);
    const existing = find(report.issueKey);
    if (existing) {
      return { ...existing, created: false, deduped: true, committed: false, commitError: null };
    }
    const date = now();
    const base = issueNoteName(report.title, date);
    const nameAt = (n) => (n === 1 ? base : `${base}-${n}`);
    fs.mkdirSync(dir, { recursive: true });
    let noteName = null;
    let notePath = null;
    let n = 1;
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS && notePath === null; attempt += 1) {
      while (fs.existsSync(path.join(dir, `${nameAt(n)}.md`))) n += 1;
      const candidate = nameAt(n);
      const candidatePath = path.join(dir, `${candidate}.md`);
      try {
        // flag wx: never overwrite a file that appeared between the existence check and the write.
        fs.writeFileSync(candidatePath, renderIssueNote({ id: candidate, report, nowMs: date.getTime() }), { flag: "wx" });
        noteName = candidate;
        notePath = candidatePath;
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err;
        // Another writer took the name. If it recorded this same key, the note exists now: dedup.
        const raced = find(report.issueKey);
        if (raced) return { ...raced, created: false, deduped: true, committed: false, commitError: null };
        n += 1; // advance past the taken name even if it is not visible to existsSync
      }
    }
    if (notePath === null) {
      throw new Error(`could not create an issue note for ${report.issueKey}: EEXIST on ${MAX_WRITE_ATTEMPTS} candidate names starting at ${base}`);
    }

    let committed = false;
    let commitError = null;
    if (typeof commit !== "function") {
      commitError = "no commit function was provided";
    } else {
      try {
        const out = await commit(notePath);
        if (out && out.commitOk === true) committed = true;
        else commitError = (out && (out.commitError || out.error)) || "commit did not report commitOk true";
      } catch (err) {
        commitError = err?.message || String(err);
      }
    }
    return { noteName, notePath, status: "open", created: true, deduped: false, committed, commitError };
  }

  return { find, record, notesDir: dir };
}
