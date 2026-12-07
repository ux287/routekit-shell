/**
 * backlog.feat.detect-project-test-runner — Stage 5 (doctor Check 12).
 *
 * runDoctor runs in-process against temp children with the fixers and Check 9b's git audit injected
 * and the detector injected as deps.detectAndStoreTestRunner (pattern:
 * tests/unit/doctor-child-runtime-gitignore.test.mjs). The same git env isolation is applied, so any
 * git a default doctor runner starts cannot reach another repository.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runDoctor } from "../../packages/cli/src/project/doctor.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
const HOOK_MANIFEST = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".routekit", "hooks-manifest.json"), "utf8"));
const RULE = ".rks/state/test-runner.json";
const BIN_REL = path.join("packages", "mcp-rks", "bin", "mcp-rks.mjs");
const STAMP = "0.74.2";
const SHELL_SKIP_REASON = "the shell's own registry record — not one of its children";
const NOT_IGNORED_LINE = "The test runner result was not stored: the child's .gitignore does not cover .rks/state/test-runner.json.";

const made = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}
function put(root, rel, body) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

let envSnapshot;
beforeEach(() => {
  envSnapshot = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("GIT_") && k !== "GIT_EXEC_PATH") delete process.env[k];
  }
  process.env.GIT_CEILING_DIRECTORIES = [os.tmpdir(), fs.realpathSync(os.tmpdir())].join(path.delimiter);
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = os.devNull;
});
afterEach(() => {
  vi.restoreAllMocks();
  while (made.length) fs.rmSync(made.pop(), { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (!(k in envSnapshot)) delete process.env[k];
  Object.assign(process.env, envSnapshot);
});

function makeShellRoot() {
  const root = tmp("trd-doctor-shell-");
  put(root, "packages/hooks/write/sample.mjs", "// canonical\n");
  fs.mkdirSync(path.join(root, "templates", "generic", ".routekit", "hooks"), { recursive: true });
  put(root, ".routekit/hooks-manifest.json", JSON.stringify(HOOK_MANIFEST, null, 2));
  return root;
}
function makeChild({ gitignore = null, contentOnly = false } = {}) {
  const root = tmp("trd-doctor-child-");
  const pj = contentOnly ? { id: "child-x", vcs: { contentOnly: true } } : { id: "child-x" };
  put(root, ".rks/project.json", JSON.stringify(pj, null, 2));
  put(root, ".mcp.json", JSON.stringify({ mcpServers: { rks: { command: "node", args: ["/some/shell/packages/mcp-rks/bin/mcp-rks.mjs"], env: {} } } }, null, 2));
  if (gitignore !== null) put(root, ".gitignore", gitignore);
  return root;
}
/** A child pinned to another rks shell R (release-pin), whose .gitignore covers every runtime path. */
function makePinnedChild() {
  const release = tmp("trd-doctor-release-");
  put(release, "package.json", JSON.stringify({ name: "routekit-shell", version: STAMP }, null, 2));
  put(release, BIN_REL, "// release mcp-rks\n");
  put(release, ".routekit/hooks-manifest.json", JSON.stringify(HOOK_MANIFEST, null, 2));
  const root = tmp("trd-doctor-pinned-");
  put(root, ".rks/project.json", JSON.stringify({ id: "child-x", rksVersion: STAMP }, null, 2));
  put(root, ".mcp.json", JSON.stringify({ mcpServers: { rks: { command: "node", args: [path.join(release, BIN_REL)], env: {} } } }, null, 2));
  put(root, ".gitignore", ".rks/\n");
  return root;
}
/** A stub IssueStore: find returns null, record resolves a created, committed result. Nothing touches disk. */
function stubIssueStore() {
  return {
    find: vi.fn(() => null),
    record: vi.fn(async (report) => {
      const noteName = `issues.2026.12.05.${report.issueKey.split(":")[1]}`;
      return { noteName, notePath: `/stub/notes/${noteName}.md`, created: true, deduped: false, status: "open", committed: true };
    }),
  };
}
function deps(records, detect, issueStore = stubIssueStore()) {
  return {
    syncHooks: vi.fn(),
    checkDrift: vi.fn(() => ({ ok: true, issues: [], srcCount: 0, destCount: 0 })),
    syncProject: vi.fn(() => []),
    repinMcpServer: vi.fn(() => ({ ok: true, changed: true })),
    migrateConfig: vi.fn(() => ({ ok: true, applied: [], noOp: true, fromVersion: 1, currentVersion: 1 })),
    upsertProject: vi.fn(),
    loadProjects: vi.fn(() => records),
    isPinned: vi.fn(() => false),
    listTrackedRuntimeArtifacts: vi.fn(() => ({ skipped: true, reason: "stubbed" })),
    detectAndStoreTestRunner: detect,
    issueStore,
  };
}
const one = (child) => [{ id: "child-x", root: child }];
const OK = (over = {}) => ({
  ok: true,
  result: { folders: [{ folder: ".", outcome: "unsupported", runners: [{ name: "mocha" }] }] },
  stored: { written: true, path: RULE },
  lines: ["project root: mocha found"],
  error: null,
  ...over,
});
const NOT_REQUESTED = { written: false, reason: "not_requested" };
const entries12 = (r, id = "child-x") => r.findings.childTestRunner.filter((e) => e.id === id);
const entry9a = (r) => r.findings.childRuntimeGitignore.find((e) => e.id === "child-x");

describe("doctor Check 12 reports the test runner and stores it only when it is safe", () => {
  it("wet run on a child whose .gitignore Check 9a repairs: called once with write true after the rule is added, and the outcome is reported", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const ignoreAtCall = [];
    const detect = vi.fn((root) => {
      ignoreAtCall.push(fs.readFileSync(path.join(root, ".gitignore"), "utf8"));
      return OK();
    });
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), detect) });
    expect(entry9a(r).ok).toBe(true);
    expect(detect.mock.calls).toEqual([[child, { write: true }]]);
    expect(ignoreAtCall[0].split(/\r?\n/)).toContain(RULE);
    expect(entries12(r)).toEqual([{
      id: "child-x",
      ok: true,
      outcomes: [{ folder: ".", outcome: "unsupported", runners: ["mocha"] }],
      lines: ["project root: mocha found"],
      issueTexts: [],
      issueNotes: [],
      stored: { written: true, path: RULE },
    }]);
  });

  it("carries each unsupported runner's issueText into the entry (ship review item 1), and none for supported runners", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const result = {
      folders: [
        { folder: ".", outcome: "several", runners: [{ name: "vitest", supported: true }, { name: "mocha", supported: false, issueText: "Title: Support the mocha test runner" }] },
        { folder: "web", outcome: "unsupported", runners: [{ name: "playwright", supported: false, issueText: "Title: Support the playwright test runner" }] },
      ],
    };
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), vi.fn(() => OK({ result }))) });
    expect(entries12(r)[0].issueTexts).toEqual([
      { folder: ".", runner: "mocha", text: "Title: Support the mocha test runner" },
      { folder: "web", runner: "playwright", text: "Title: Support the playwright test runner" },
    ]);
  });

  it("dry run: called with write false, notStoredReason dry_run, and the child .gitignore is unchanged", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const detect = vi.fn(() => OK({ stored: NOT_REQUESTED }));
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: true, deps: deps(one(child), detect) });
    expect(detect.mock.calls).toEqual([[child, { write: false }]]);
    expect(entries12(r)[0]).toMatchObject({ ok: true, notStoredReason: "dry_run", stored: NOT_REQUESTED });
    expect(fs.readFileSync(path.join(child, ".gitignore"), "utf8")).toBe("node_modules/\n");
  });

  it("Check 9a not ok (the .gitignore cannot be read): write false, notStoredReason not_ignored, and the not-stored line", async () => {
    const child = makeChild();
    fs.mkdirSync(path.join(child, ".gitignore"));
    const detect = vi.fn(() => OK({ stored: NOT_REQUESTED }));
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), detect) });
    expect(entry9a(r).ok).toBe(false);
    expect(detect.mock.calls).toEqual([[child, { write: false }]]);
    const [e] = entries12(r);
    expect(e.notStoredReason).toBe("not_ignored");
    expect(e.lines).toContain(NOT_IGNORED_LINE);
  });

  it("a content-only child (Check 9a ok, reason content-only) is stored: write true", async () => {
    const child = makeChild({ gitignore: "client-rule\n", contentOnly: true });
    const detect = vi.fn(() => OK());
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), detect) });
    expect(entry9a(r)).toMatchObject({ ok: true, reason: "content-only" });
    expect(detect.mock.calls).toEqual([[child, { write: true }]]);
    expect(entries12(r)[0]).not.toHaveProperty("notStoredReason");
  });

  it("a child pinned to another rks shell is not stored: write false, notStoredReason not_managed, although its .gitignore covers the record", async () => {
    const child = makePinnedChild();
    const detect = vi.fn(() => OK({ stored: NOT_REQUESTED }));
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), detect) });
    expect(entry9a(r).ok).toBe(true);
    expect(detect.mock.calls).toEqual([[child, { write: false }]]);
    expect(entries12(r)[0].notStoredReason).toBe("not_managed");
  });

  it("a detector failure result is recorded with ok false, no outcomes and the error", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const failed = { ok: false, result: null, stored: { written: false, reason: "detection_failed" }, lines: ["Test runner detection failed: boom"], error: "boom" };
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), vi.fn(() => failed)) });
    expect(entries12(r)[0]).toMatchObject({ ok: false, outcomes: [], lines: ["Test runner detection failed: boom"], issueTexts: [], error: "boom" });
  });

  it("a detector that throws is recorded, not thrown, and Check 12 adds no nonRecoverable entry", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const detect = vi.fn(() => {
      throw new Error("boom");
    });
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), detect) });
    expect(entries12(r)).toEqual([{ id: "child-x", ok: false, outcomes: [], lines: [], issueTexts: [], error: "boom" }]);
    expect(r.findings.nonRecoverable.filter((n) => n.check === 12)).toEqual([]);
  });

  const UNSUPPORTED_RESULT = {
    folders: [
      { folder: ".", outcome: "several", runners: [{ name: "vitest", supported: true }, { name: "mocha", supported: false, issueText: "Title: Support the mocha test runner" }] },
      { folder: "web", outcome: "unsupported", runners: [{ name: "mocha", supported: false, issueText: "Title: Support the mocha test runner" }] },
      { folder: "e2e", outcome: "unsupported", runners: [{ name: "playwright", supported: false, issueText: "Title: Support the playwright test runner" }] },
    ],
  };

  it("wet run records one issue note per unsupported runner through the injected issueStore and reports issueNotes", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const store = stubIssueStore();
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), vi.fn(() => OK({ result: UNSUPPORTED_RESULT })), store) });
    expect(r.ok).toBe(true);
    expect(store.record.mock.calls.map((c) => c[0])).toEqual([
      { issueKey: "test-runner-unsupported:mocha", category: "test-runner-unsupported", title: "Support the mocha test runner", body: "Title: Support the mocha test runner" },
      { issueKey: "test-runner-unsupported:playwright", category: "test-runner-unsupported", title: "Support the playwright test runner", body: "Title: Support the playwright test runner" },
    ]);
    expect(entries12(r)[0].issueNotes).toEqual([
      { runner: "mocha", noteName: "issues.2026.12.05.mocha", notePath: "/stub/notes/issues.2026.12.05.mocha.md", created: true, deduped: false, status: "open", committed: true, commitError: null },
      { runner: "playwright", noteName: "issues.2026.12.05.playwright", notePath: "/stub/notes/issues.2026.12.05.playwright.md", created: true, deduped: false, status: "open", committed: true, commitError: null },
    ]);
    expect(entries12(r)[0]).not.toHaveProperty("issueNotesError");
  });

  it("dry run never calls issueStore.record and reports existing notes with created false", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const store = stubIssueStore();
    store.find = vi.fn((key) => (key === "test-runner-unsupported:mocha"
      ? { noteName: "issues.triage.mocha", notePath: "/stub/notes/issues.triage.mocha.md", status: "triaged" }
      : null));
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: true, deps: deps(one(child), vi.fn(() => OK({ result: UNSUPPORTED_RESULT, stored: NOT_REQUESTED })), store) });
    expect(store.record).toHaveBeenCalledTimes(0);
    expect(store.find.mock.calls.map((c) => c[0])).toEqual(["test-runner-unsupported:mocha", "test-runner-unsupported:playwright"]);
    expect(entries12(r)[0].issueNotes).toEqual([
      { runner: "mocha", noteName: "issues.triage.mocha", notePath: "/stub/notes/issues.triage.mocha.md", created: false, deduped: true, status: "triaged", committed: false, commitError: null },
    ]);
  });

  it("an issueStore that throws leaves doctor ok and records issueNotesError on the entry", async () => {
    const child = makeChild({ gitignore: "node_modules/\n" });
    const store = stubIssueStore();
    store.record = vi.fn(async () => { throw new Error("disk full"); });
    const r = await runDoctor({ shellRoot: makeShellRoot(), dryRun: false, deps: deps(one(child), vi.fn(() => OK({ result: UNSUPPORTED_RESULT })), store) });
    expect(r.ok).toBe(true);
    expect(r.findings.nonRecoverable.filter((n) => n.check === 12)).toEqual([]);
    expect(entries12(r)[0]).toMatchObject({ ok: true, issueNotesError: "disk full" });
    expect(entries12(r)[0].issueTexts.map((t) => t.runner)).toEqual(["mocha", "mocha", "playwright"]);
  });

  it("the shell's own registry record gets a skipped entry and the detector is never called with the shell root", async () => {
    const shellRoot = makeShellRoot();
    const child = makeChild({ gitignore: "node_modules/\n" });
    const detect = vi.fn(() => OK());
    const r = await runDoctor({ shellRoot, dryRun: false, deps: deps([{ id: "shell", root: shellRoot }, ...one(child)], detect) });
    expect(r.findings.skippedShellRecord).toEqual({ id: "shell", root: shellRoot });
    expect(entries12(r, "shell")).toEqual([{ id: "shell", skipped: true, reason: SHELL_SKIP_REASON }]);
    expect(detect.mock.calls.map((c) => c[0])).toEqual([child]);
  });
});
