/**
 * backlog.feat.local-issue-notes — the local issue-note store.
 * Real temp notes directories; commit is an injected vi.fn, so nothing touches git.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  ISSUE_NOTE_PREFIX,
  ISSUE_STATUSES,
  MAX_WRITE_ATTEMPTS,
  issueNoteName,
  renderIssueNote,
  readIssueKey,
  createLocalNoteIssueStore,
} from "../../packages/mcp-rks/src/shared/issue-reports.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MODULE = path.join(REPO_ROOT, "packages/mcp-rks/src/shared/issue-reports.mjs");
const FIXED = new Date(2026, 11, 5, 10, 0, 0);
const MOCHA_NOTE = "issues.2026.12.05.support-the-mocha-test-runner";
const dirs = [];

function tempNotesDir(...segments) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-issue-notes-"));
  dirs.push(root);
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function report(overrides = {}) {
  return {
    issueKey: "test-runner-unsupported:mocha",
    category: "test-runner-unsupported",
    title: "Support the mocha test runner",
    body: "Title: Support the mocha test runner\n\n- Runner: mocha",
    ...overrides,
  };
}

function okCommit() {
  return vi.fn(async () => ({ commitOk: true }));
}

function issueFiles(dir) {
  return fs.readdirSync(dir).filter((f) => f.startsWith(ISSUE_NOTE_PREFIX) && f.endsWith(".md")).sort();
}

function frontmatterOf(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) throw new Error("no frontmatter");
  return yaml.load(m[1]);
}

function eexist() {
  return Object.assign(new Error("EEXIST: file already exists, open"), { code: "EEXIST" });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("issue-reports — local note store", () => {
  it("exports the store API and imports only node:fs and node:path", () => {
    expect(ISSUE_NOTE_PREFIX).toBe("issues.");
    expect(ISSUE_STATUSES).toEqual(["open", "triaged", "filed", "closed", "wontfix"]);
    expect([issueNoteName, renderIssueNote, readIssueKey, createLocalNoteIssueStore].map((fn) => typeof fn))
      .toEqual(["function", "function", "function", "function"]);
    const src = fs.readFileSync(MODULE, "utf8");
    const specifiers = [...src.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)]
      .map((m) => m[1] || m[2] || m[3]);
    expect([...new Set(specifiers)].sort()).toEqual(["node:fs", "node:path"]);
  });

  it("createLocalNoteIssueStore returns an object with find and record", () => {
    const store = createLocalNoteIssueStore({ notesDir: tempNotesDir(), commit: okCommit(), now: () => FIXED });
    expect(typeof store.find).toBe("function");
    expect(typeof store.record).toBe("function");
    expect(store.find("test-runner-unsupported:none")).toBeNull();
  });

  it("record on a new key writes issues.<date>.<slug>.md with parseable frontmatter and returns created true", async () => {
    const dir = tempNotesDir();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit: okCommit(), now: () => FIXED });
    const r = await store.record(report());
    expect(r.created).toBe(true);
    expect(r.noteName).toBe(MOCHA_NOTE);
    expect(issueFiles(dir)).toEqual([`${MOCHA_NOTE}.md`]);
    const fm = frontmatterOf(fs.readFileSync(path.join(dir, `${MOCHA_NOTE}.md`), "utf8"));
    expect(fm).toMatchObject({
      id: MOCHA_NOTE,
      title: "Support the mocha test runner",
      status: "open",
      issueKey: "test-runner-unsupported:mocha",
      category: "test-runner-unsupported",
      created: FIXED.getTime(),
      updated: FIXED.getTime(),
    });
    expect(typeof fm.desc).toBe("string");
  });

  it("a second record with the same issueKey writes nothing, never commits, and returns deduped", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const first = await store.record(report());
    const bytes = fs.readFileSync(path.join(dir, `${MOCHA_NOTE}.md`));
    commit.mockClear();
    const second = await store.record(report({ title: "Another title for mocha" }));
    expect(second).toMatchObject({ created: false, deduped: true, noteName: first.noteName });
    expect(commit).toHaveBeenCalledTimes(0);
    expect(issueFiles(dir)).toEqual([`${MOCHA_NOTE}.md`]);
    expect(fs.readFileSync(path.join(dir, `${MOCHA_NOTE}.md`)).equals(bytes)).toBe(true);
  });

  it("dedup still matches after the note is renamed within issues.* and re-statused triaged, and leaves it byte for byte", async () => {
    const dir = tempNotesDir();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit: okCommit(), now: () => FIXED });
    await store.record(report());
    const moved = path.join(dir, "issues.triage.mocha-runner.md");
    fs.renameSync(path.join(dir, `${MOCHA_NOTE}.md`), moved);
    fs.writeFileSync(moved, fs.readFileSync(moved, "utf8").replace('status: "open"', 'status: "triaged"'));
    const bytes = fs.readFileSync(moved);
    const r = await store.record(report());
    expect(r).toMatchObject({ created: false, deduped: true, status: "triaged" });
    expect(issueFiles(dir)).toEqual(["issues.triage.mocha-runner.md"]);
    expect(fs.readFileSync(moved).equals(bytes)).toBe(true);
  });

  it("dedup matches a note whose issueKey and status were re-saved in unquoted and single-quoted YAML form", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    await store.record(report());
    const file = path.join(dir, `${MOCHA_NOTE}.md`);
    const quoted = fs.readFileSync(file, "utf8");
    const unquoted = quoted
      .replace('issueKey: "test-runner-unsupported:mocha"', "issueKey: test-runner-unsupported:mocha")
      .replace('status: "open"', "status: triaged");
    expect(unquoted).not.toBe(quoted);
    fs.writeFileSync(file, unquoted);
    expect(readIssueKey(unquoted)).toBe("test-runner-unsupported:mocha");
    commit.mockClear();
    const a = await store.record(report());
    expect(a).toMatchObject({ created: false, deduped: true, noteName: MOCHA_NOTE, status: "triaged" });
    expect(fs.readFileSync(file, "utf8")).toBe(unquoted);
    const single = quoted
      .replace('issueKey: "test-runner-unsupported:mocha"', "issueKey: 'test-runner-unsupported:mocha'")
      .replace('status: "open"', "status: 'filed'");
    fs.writeFileSync(file, single);
    expect(readIssueKey(single)).toBe("test-runner-unsupported:mocha");
    const b = await store.record(report());
    expect(b).toMatchObject({ created: false, deduped: true, noteName: MOCHA_NOTE, status: "filed" });
    expect(fs.readFileSync(file, "utf8")).toBe(single);
    expect(commit).toHaveBeenCalledTimes(0);
    expect(issueFiles(dir)).toEqual([`${MOCHA_NOTE}.md`]);
  });

  it("a body containing a triple-backtick fence is wrapped in a longer fence and stays verbatim", async () => {
    const dir = tempNotesDir();
    const body = "Title: Support the mocha test runner\n\n```js\nconsole.error(1)\n```\nafter ```` four";
    const store = createLocalNoteIssueStore({ notesDir: dir, commit: okCommit(), now: () => FIXED });
    const r = await store.record(report({ body }));
    const text = fs.readFileSync(path.join(dir, `${r.noteName}.md`), "utf8");
    expect(text).toContain(`\`\`\`\`\`text\n${body}\n\`\`\`\`\`\n`);
    const plain = renderIssueNote({ id: "x", report: report({ body: "no backticks" }), nowMs: 1 });
    expect(plain).toContain("```text\nno backticks\n```\n");
    expect(plain).not.toContain("````");
  });

  it("two different keys whose titles give the same slug on the same date get distinct files, the second suffixed -2", async () => {
    const dir = tempNotesDir();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit: okCommit(), now: () => FIXED });
    const a = await store.record(report({ issueKey: "k:one" }));
    const b = await store.record(report({ issueKey: "k:two" }));
    expect(a.noteName).toBe(MOCHA_NOTE);
    expect(b.noteName).toBe(`${MOCHA_NOTE}-2`);
    expect(issueFiles(dir)).toEqual([`${MOCHA_NOTE}-2.md`, `${MOCHA_NOTE}.md`]);
  });

  it("the note body holds the report body verbatim and no caller-supplied project id or path", async () => {
    const dir = tempNotesDir("secret-client-project", "notes");
    const body = "Title: Support the mocha test runner\n\n- Runner: mocha\n- Marker: body-verbatim-7f3a";
    const store = createLocalNoteIssueStore({ notesDir: dir, commit: okCommit(), now: () => FIXED });
    const r = await store.record(report({ body }));
    const text = fs.readFileSync(path.join(dir, `${r.noteName}.md`), "utf8");
    expect(text).toContain(body);
    expect(text).not.toContain("secret-client-project");
    expect(text).not.toContain(dir);
  });

  it("record reports committed true only when commit resolves commitOk true", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const r = await store.record(report());
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toBe(r.notePath);
    expect(fs.existsSync(r.notePath)).toBe(true);
    expect(r.committed).toBe(true);
  });

  it("a commit that resolves commitOk false leaves the note on disk with committed false and a commitError", async () => {
    const dir = tempNotesDir();
    const commit = vi.fn(async () => ({ commitOk: false, error: "refusing to commit on a protected branch" }));
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const r = await store.record(report());
    expect(commit).toHaveBeenCalledTimes(1);
    expect(r.created).toBe(true);
    expect(r.committed).toBe(false);
    expect(r.commitError).toBeTruthy();
    expect(fs.existsSync(path.join(dir, `${MOCHA_NOTE}.md`))).toBe(true);
  });

  it("a commit that throws leaves the note on disk with committed false and a commitError", async () => {
    const dir = tempNotesDir();
    const commit = vi.fn(async () => { throw new Error("git failed"); });
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const r = await store.record(report());
    expect(commit).toHaveBeenCalledTimes(1);
    expect(r.created).toBe(true);
    expect(r.committed).toBe(false);
    expect(r.commitError).toBeTruthy();
    expect(fs.existsSync(path.join(dir, `${MOCHA_NOTE}.md`))).toBe(true);
  });

  it("an EEXIST race against a writer of the same issueKey returns deduped, keeps one note and never commits", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const realWrite = fs.writeFileSync;
    const competing = renderIssueNote({ id: MOCHA_NOTE, report: report(), nowMs: FIXED.getTime() });
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce((file) => {
      realWrite.call(fs, file, competing, { flag: "wx" });
      throw eexist();
    });
    const r = await store.record(report());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ noteName: MOCHA_NOTE, created: false, deduped: true, committed: false, commitError: null });
    expect(issueFiles(dir)).toEqual([`${MOCHA_NOTE}.md`]);
    expect(commit).toHaveBeenCalledTimes(0);
    spy.mockRestore();
  });

  it("an EEXIST race against a different key writes the note under the next free suffix", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw eexist(); });
    const r = await store.record(report());
    expect(r).toMatchObject({ noteName: `${MOCHA_NOTE}-2`, created: true, deduped: false });
    expect(issueFiles(dir)).toEqual([`${MOCHA_NOTE}-2.md`]);
    const fm = frontmatterOf(fs.readFileSync(path.join(dir, `${MOCHA_NOTE}-2.md`), "utf8"));
    expect(fm.issueKey).toBe(report().issueKey);
    expect(fm.id).toBe(`${MOCHA_NOTE}-2`);
    expect(commit).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("a write error other than EEXIST propagates unchanged and never commits", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const failure = Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" });
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation(() => { throw failure; });
    await expect(store.record(report())).rejects.toBe(failure);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(0);
    expect(issueFiles(dir)).toEqual([]);
    spy.mockRestore();
  });

  it("a persistent EEXIST stops at the attempt cap with an error naming EEXIST", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation(() => { throw eexist(); });
    await expect(store.record(report())).rejects.toThrow(/EEXIST/);
    expect(MAX_WRITE_ATTEMPTS).toBe(20);
    expect(spy).toHaveBeenCalledTimes(MAX_WRITE_ATTEMPTS);
    expect(commit).toHaveBeenCalledTimes(0);
    expect(issueFiles(dir)).toEqual([]);
    spy.mockRestore();
  });

  it("a newline in the title leaves a one-line heading and a verbatim frontmatter title", () => {
    const title = "Support the mocha\ntest runner";
    const text = renderIssueNote({ id: "x", report: report({ title }), nowMs: 1 });
    const headings = text.split("\n").filter((line) => line.startsWith("# "));
    expect(headings).toEqual(["# Support the mocha test runner"]);
    expect(frontmatterOf(text).title).toBe(title);
  });

  it("CRLF and runs of line breaks in the title collapse to single spaces in the heading only", () => {
    const title = "Support\r\nthe mocha\n\n\r\ntest\r\rrunner";
    const text = renderIssueNote({ id: "x", report: report({ title }), nowMs: 1 });
    const headings = text.split("\n").filter((line) => line.startsWith("# "));
    expect(headings).toEqual(["# Support the mocha test runner"]);
    expect(text).not.toContain("\r");
    expect(frontmatterOf(text).title).toBe(title);
  });

  it("a store without a commit function writes the note and reports no commit function was provided", async () => {
    const dir = tempNotesDir();
    const store = createLocalNoteIssueStore({ notesDir: dir, now: () => FIXED });
    const r = await store.record(report());
    expect(r).toMatchObject({ created: true, committed: false, commitError: "no commit function was provided" });
    expect(fs.existsSync(path.join(dir, `${MOCHA_NOTE}.md`))).toBe(true);
    expect(issueFiles(dir)).toEqual([`${MOCHA_NOTE}.md`]);
  });

  it("record rejects an invalid report naming the field and writes no file", async () => {
    const dir = tempNotesDir();
    const commit = okCommit();
    const store = createLocalNoteIssueStore({ notesDir: dir, commit, now: () => FIXED });
    const { issueKey: _k, ...noKey } = report();
    const { category: _c, ...noCategory } = report();
    const { title: _t, ...noTitle } = report();
    await expect(store.record(noKey)).rejects.toThrow("report.issueKey must be a non-empty string");
    await expect(store.record(noCategory)).rejects.toThrow("report.category must be a non-empty string");
    await expect(store.record(noTitle)).rejects.toThrow("report.title must be a non-empty string");
    await expect(store.record(report({ body: 42 }))).rejects.toThrow("report.body must be a non-empty string");
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(commit).toHaveBeenCalledTimes(0);
  });
});
