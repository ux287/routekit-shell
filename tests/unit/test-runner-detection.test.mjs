/**
 * backlog.feat.detect-project-test-runner — Stage 1 (core).
 *
 * Drives packages/mcp-rks/src/shared/test-runner-detection.mjs against real temp fixtures.
 * Fixtures live under TEMP_BASE (tests/helpers/tmp.mjs makeTempDir), never inside the repo,
 * and are removed after each test. No test here spawns a subprocess: child_process is replaced
 * with spies so that any process the detector starts is observed, and asserted absent.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeTempDir } from "../helpers/tmp.mjs";

const p = vi.hoisted(() => Object.fromEntries(
  ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map((k) => [k, vi.fn()]),
));
vi.mock("child_process", async (io) => ({ ...(await io()), ...p }));
vi.mock("node:child_process", async (io) => ({ ...(await io()), ...p }));

import {
  SIGN_KINDS,
  TEST_RUNNER_RECORD_REL,
  RKS_SEEDED_FILES,
  loadRunnerSigns,
  scriptNamesWord,
  findCandidateFolders,
  detectTestRunners,
  describeTestRunnerResult,
  readTestRunnerRecord,
  detectAndStoreTestRunner,
  buildTestRunnerCheck,
  writeTestRunnerRecord,
  listIssueTexts,
  listIssueReports,
} from "../../packages/mcp-rks/src/shared/test-runner-detection.mjs";

const DETECTOR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../packages/mcp-rks/src/shared/test-runner-detection.mjs",
);
const RKS_VERSION = "9.9.9";
const roots = [];

function fixture(files = {}) {
  const root = makeTempDir("rks-detect-runner");
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  return root;
}
const detect = (root, opts = {}) => detectTestRunners(root, { rksVersion: RKS_VERSION, ...opts });
const folderOf = (result, rel) => result.folders.find((f) => f.folder === rel);
const rootLine = (result) => describeTestRunnerResult(result).find((l) => l.startsWith("project root:"));
const spawned = () => Object.entries(p).filter(([, fn]) => fn.mock.calls.length > 0).map(([name]) => name);
// mocha is the unsupported example (ARCH round 1 item 3): jest becomes supported in
// backlog.feat.jest-first-class-runner, and these tests must not need editing when it does.
const MOCHA_PKG = { name: "x", devDependencies: { mocha: "10.2.0" } };

beforeEach(() => {
  for (const fn of Object.values(p)) fn.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

describe("test-runner-detection — signs and outcomes", () => {
  it("loads the runner list from test-runner-signs.json; vitest and pytest are supported, node:test, playwright and mocha are not, and jest's flag is not pinned", () => {
    // jest's supported value is deliberately not pinned: backlog.feat.jest-first-class-runner flips it
    // without editing this file (ARCH round 2, item 11).
    const byName = Object.fromEntries(loadRunnerSigns().map((r) => [r.name, r.supported]));
    expect(Object.keys(byName).sort()).toEqual(["jest", "mocha", "node:test", "playwright", "pytest", "vitest"]);
    expect(Object.values(byName).every((v) => typeof v === "boolean")).toBe(true);
    expect({ vitest: byName.vitest, pytest: byName.pytest, "node:test": byName["node:test"], playwright: byName.playwright, mocha: byName.mocha })
      .toEqual({ vitest: true, pytest: true, "node:test": false, playwright: false, mocha: false });
  });

  it("finds each of vitest, pytest, jest, node:test, playwright and mocha from its own sign", () => {
    // jest's outcome follows its flag rather than pinning it (ARCH round 2, item 11).
    const JEST_OUTCOME = loadRunnerSigns().find((r) => r.name === "jest").supported ? "supported" : "unsupported";
    const cases = [
      ["vitest", { "vitest.config.ts": "export default {};\n" }, "configFile", "supported"],
      ["pytest", { "pytest.ini": "[pytest]\n" }, "configFile", "supported"],
      ["jest", { "package.json": { name: "x", jest: { testEnvironment: "node" } } }, "packageJsonKey", JEST_OUTCOME],
      ["node:test", { "package.json": { name: "x", scripts: { test: "node --test" } } }, "testScript", "unsupported"],
      ["playwright", { "package.json": { name: "x", devDependencies: { "@playwright/test": "1.40.0" } } }, "devDependency", "unsupported"],
      ["mocha", { ".mocharc.json": "{}\n" }, "configFile", "unsupported"],
    ];
    const observed = cases.map(([name, files]) => {
      const f = folderOf(detect(fixture(files)), ".");
      return { name, outcome: f.outcome, runners: f.runners.map((r) => r.name), kinds: f.runners.flatMap((r) => r.signs.map((s) => s.kind)) };
    });
    expect(observed).toEqual(cases.map(([name, , kind, outcome]) => ({ name, outcome, runners: [name], kinds: [kind] })));
  });

  it("names a supported runner with the sign that proves it", () => {
    const r = detect(fixture({ "package.json": { name: "x", devDependencies: { vitest: "1.6.0" } } }));
    const f = folderOf(r, ".");
    expect(f.outcome).toBe("supported");
    expect(f.runners[0]).toMatchObject({ name: "vitest", supported: true, version: "1.6.0" });
    expect(f.runners[0].signs).toContainEqual({ kind: "devDependency", detail: "vitest in devDependencies" });
    expect(rootLine(r)).toBe("project root: vitest (supported), found by vitest in devDependencies");
  });

  it("jest is supported and a Jest-only project is supported", () => {
    // Pinned by backlog.feat.jest-first-class-runner, which adds the jest result adapter.
    expect(loadRunnerSigns().find((r) => r.name === "jest")).toMatchObject({ name: "jest", supported: true });
    const f = folderOf(detect(fixture({ "package.json": { name: "x", devDependencies: { jest: "29.7.0" } } })), ".");
    expect(f.outcome).toBe("supported");
    expect(f.runners.map((r) => r.name)).toEqual(["jest"]);
    expect(f.runners[0]).toMatchObject({ name: "jest", supported: true, version: "29.7.0" });
    expect(f.runners[0].signs).toContainEqual({ kind: "devDependency", detail: "jest in devDependencies" });
    expect(rootLine(detect(fixture({ "package.json": { name: "x", devDependencies: { jest: "29.7.0" } } }))))
      .toBe("project root: jest (supported), found by jest in devDependencies");
    expect(spawned()).toEqual([]);
  });

  it("names an unsupported runner, says rks cannot read it yet, and names the local notes/issues.* note", () => {
    const r = detect(fixture({ "package.json": MOCHA_PKG }));
    const f = folderOf(r, ".");
    expect(f.outcome).toBe("unsupported");
    expect(f.runners[0]).toMatchObject({ name: "mocha", supported: false });
    const text = f.runners[0].issueText;
    expect(text).toContain("Support the mocha test runner");
    expect(text).toContain("- Runner version: 10.2.0");
    expect(text).toContain(`- How it was found: ${SIGN_KINDS.devDependency}`);
    expect(text).toContain(`- rks version: ${RKS_VERSION}`);
    const line = rootLine(r);
    expect(line).toMatch(/cannot read its test results yet/);
    expect(line).toContain("notes/issues.*");
    expect(line).not.toMatch(/GitHub issue/);
    expect(line).toMatch(/rks sends nothing/);
  });

  it("says so when no runner is found", () => {
    const r = detect(fixture({ "package.json": { name: "x" } }));
    expect(folderOf(r, ".").outcome).toBe("none");
    expect(folderOf(r, ".").runners).toEqual([]);
    expect(rootLine(r)).toBe("project root: no test runner found. Set testCommand in .rks/project.json.");
  });

  it("keeps project, folder, branch, remote, script and private package names out of the issue text", () => {
    const root = fixture({
      ".git/HEAD": "ref: refs/heads/marker-branch-qq\n",
      ".git/config": `[remote "origin"]\n\turl = https://example.invalid/marker-org-qq/marker-repo-qq.git\n`,
      "zz-marker-folder/package.json": {
        name: "marker-project-qq",
        scripts: { test: "mocha --config marker-script-qq.config.js" },
        dependencies: { "@marker-scope-qq/private-lib": "1.0.0" },
        devDependencies: { mocha: "^10.2.0" },
      },
    });
    const f = folderOf(detect(root), "zz-marker-folder");
    expect(f.outcome).toBe("unsupported");
    expect(f.runners.map((x) => x.name)).toEqual(["mocha"]);
    const text = f.runners[0].issueText;
    expect(text).toContain("mocha");
    expect(text).toContain("not stated as a plain version");
    const markers = ["marker-project-qq", "zz-marker-folder", "marker-branch-qq", "marker-org-qq", "marker-repo-qq", "marker-script-qq", "marker-scope-qq", "private-lib", root];
    expect(markers.filter((m) => text.includes(m))).toEqual([]);
  });

  it("the detector module itself imports no network or child_process module, and fetch is never called", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("network used");
    });
    const out = detectAndStoreTestRunner(fixture({ "package.json": MOCHA_PKG }));
    expect(out.ok).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    const src = fs.readFileSync(DETECTOR, "utf8");
    const specifiers = [...src.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] || m[2]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => /^(node:)?(http|https|http2|net|tls|dgram|dns|child_process)$/.test(s))).toEqual([]);
  });

  it("starts no process and loads no project file as code", () => {
    const root = fixture({
      "vitest.config.mjs": "globalThis.__rksDetectLoaded = 'vitest';\nexport default {};\n",
      "jest.config.js": "globalThis.__rksDetectLoaded = 'jest';\nmodule.exports = {};\n",
      "package.json": { name: "x", scripts: { test: "vitest run" } },
    });
    delete globalThis.__rksDetectLoaded;
    const r = detect(root);
    expect(folderOf(r, ".").runners.map((x) => x.name)).toEqual(["jest", "vitest"]);
    expect(globalThis.__rksDetectLoaded).toBeUndefined();
    expect(spawned()).toEqual([]);
  });

  it("reports a malformed testCommand as malformed with the reader's reason, and reports commitTestCommand set or missing", () => {
    const malformed = detect(fixture({ ".rks/project.json": { testCommand: "npm test" } }));
    expect(malformed.configured.testCommand).toEqual({ state: "malformed", reason: "malformed" });
    expect(malformed.configured.commitTestCommand).toEqual({ state: "missing" });
    expect(malformed.declared).toBeNull();
    const lines = describeTestRunnerResult(malformed);
    expect(lines).toContain("testCommand is malformed (malformed), so it is not used");
    expect(lines).toContain("commitTestCommand is missing");
    const set = detect(fixture({ ".rks/project.json": { commitTestCommand: { cmd: "npm", args: ["test"] } } }));
    expect(set.configured.commitTestCommand).toEqual({ state: "set", cmd: "npm", args: ["test"] });
    expect(describeTestRunnerResult(set)).toContain("commitTestCommand is set");
  });

  it("lists two runners in one folder and picks neither", () => {
    const r = detect(fixture({ "package.json": { name: "x", devDependencies: { vitest: "1.6.0", mocha: "10.2.0" } } }));
    const f = folderOf(r, ".");
    expect(f.outcome).toBe("several");
    expect(f.runners.map((x) => x.name)).toEqual(["mocha", "vitest"]);
    expect(r.declared).toBeNull();
    expect(rootLine(r)).toBe("project root: several test runners found (mocha, vitest). None was picked. Set testCommand in .rks/project.json to choose.");
  });

  it("gives one result per folder: Python at the root and mocha in frontend/", () => {
    const r = detect(fixture({
      "pyproject.toml": "[project]\nname = \"x\"\n\n[tool.pytest.ini_options]\naddopts = \"-q\"\n",
      "frontend/package.json": { name: "web", devDependencies: { mocha: "10.2.0" } },
    }));
    expect(r.folders.map((f) => [f.folder, f.outcome, f.runners.map((x) => x.name)])).toEqual([
      [".", "supported", ["pytest"]],
      ["frontend", "unsupported", ["mocha"]],
    ]);
  });

  it("reports a set testCommand as declared, claims nothing about which command exec runs, and does not change it", () => {
    const root = fixture({ ".rks/project.json": { testCommand: { cmd: "npx", args: ["mocha"] } }, "package.json": MOCHA_PKG });
    const projectJson = path.join(root, ".rks", "project.json");
    const before = fs.readFileSync(projectJson, "utf8");
    const out = detectAndStoreTestRunner(root);
    expect(out.result.declared).toEqual({ source: "testCommand", cmd: "npx", args: ["mocha"] });
    expect(out.result).not.toHaveProperty("inUse");
    expect(out.lines[0]).toBe("testCommand is declared in .rks/project.json: npx mocha");
    expect(out.lines.filter((l) => /in use/i.test(l))).toEqual([]);
    expect(fs.readFileSync(projectJson, "utf8")).toBe(before);
    expect(JSON.parse(fs.readFileSync(path.join(root, TEST_RUNNER_RECORD_REL), "utf8"))).not.toHaveProperty("testCommand");
  });

  it("reports a broken manifest as broken, not as none found", () => {
    const r = detect(fixture({ "package.json": "{ not json" }));
    const f = folderOf(r, ".");
    expect(f.outcome).toBe("broken");
    expect(f.problems.map((x) => x.file)).toEqual(["package.json"]);
    expect(rootLine(r)).toMatch(/package\.json could not be read/);
    expect(rootLine(r)).not.toMatch(/no test runner found/);
  });

  it("never counts the vitest config files rks seeds as a sign of vitest", () => {
    expect(RKS_SEEDED_FILES).toEqual(["vitest.config.unit.mjs", "vitest.config.base.mjs"]);
    const files = Object.fromEntries(RKS_SEEDED_FILES.map((f) => [f, "export default {};\n"]));
    expect(folderOf(detect(fixture(files)), ".").outcome).toBe("none");
  });

  it("skips installed packages and ignored folders, and says when the folder limit is reached", () => {
    const root = fixture({
      ".gitignore": "generated/\n",
      "node_modules/dep/package.json": { name: "dep", devDependencies: { jest: "29.7.0" } },
      "generated/package.json": { name: "gen" },
      "a/package.json": { name: "a" },
      "b/package.json": { name: "b" },
      "c/package.json": { name: "c" },
    });
    expect(findCandidateFolders(root)).toEqual({ folders: [".", "a", "b", "c"], truncated: false });
    const r = detect(root, { folderLimit: 3 });
    expect(r.truncated).toBe(true);
    expect(r.folders.map((f) => f.folder)).toEqual([".", "a", "b"]);
    expect(describeTestRunnerResult(r)).toContain("Stopped after 3 folders. Other folders were not checked.");
  });

  it("matches a script word only as a whole command word", () => {
    expect([
      scriptNamesWord("npx vitest run", "vitest"),
      scriptNamesWord("vitestish", "vitest"),
      scriptNamesWord("node --test src", "node --test"),
      scriptNamesWord("cross-env CI=1 jest", "jest"),
      scriptNamesWord("jest-junit", "jest"),
    ]).toEqual([true, false, true, true, false]);
  });
});

describe("test-runner-detection — ship review follow-ups", () => {
  const REPORT = (where, name) => `${where}: ${name} is not supported yet. routekit doctor records it as a local issue note under notes/issues.* in the rks repo. rks sends nothing.`;

  it("item 2: an unsupported runner in a several folder gets the reporting instruction; a supported one does not", () => {
    const r = detect(fixture({ "package.json": { name: "x", devDependencies: { vitest: "1.6.0", mocha: "10.2.0" } } }));
    expect(folderOf(r, ".").outcome).toBe("several");
    const lines = describeTestRunnerResult(r);
    expect(lines).toContain(REPORT("project root", "mocha"));
    expect(lines.filter((l) => l.includes("vitest is not supported"))).toEqual([]);
  });

  it("item 2: an unsupported runner in a broken folder gets the reporting instruction", () => {
    const r = detect(fixture({ "package.json": "{ not json", ".mocharc.json": "{}\n" }));
    const f = folderOf(r, ".");
    expect(f.outcome).toBe("broken");
    expect(f.runners.map((x) => x.name)).toEqual(["mocha"]);
    expect(describeTestRunnerResult(r)).toContain(REPORT("project root", "mocha"));
  });

  it("item 3: with testCommand declared, the several and none lines give no testCommand advice", () => {
    const tc = { ".rks/project.json": { testCommand: { cmd: "npx", args: ["mocha"] } } };
    const several = detect(fixture({ ...tc, "package.json": { name: "x", devDependencies: { vitest: "1.6.0", mocha: "10.2.0" } } }));
    expect(several.declared).not.toBeNull();
    expect(rootLine(several)).toBe("project root: several test runners found (mocha, vitest). None was picked.");
    const none = detect(fixture({ ...tc, "package.json": { name: "x" } }));
    expect(rootLine(none)).toBe("project root: no test runner found.");
    expect(describeTestRunnerResult(none).filter((l) => l.includes("Set testCommand"))).toEqual([]);
  });

  it("item 4: a failed rename leaves no temporary file behind and is reported, not thrown", () => {
    const root = fixture({});
    const out = writeTestRunnerRecord(root, { version: 1 }, { rename: () => { throw new Error("EXDEV rename failed"); } });
    expect(out).toEqual({ written: false, path: TEST_RUNNER_RECORD_REL, error: "EXDEV rename failed" });
    const dir = path.join(root, path.dirname(TEST_RUNNER_RECORD_REL));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("item 1: detectAndStoreTestRunner returns each unsupported runner's issue text as issueTexts; a failure returns none", () => {
    const out = detectAndStoreTestRunner(fixture({ "package.json": MOCHA_PKG }), { write: false });
    expect(out.issueTexts).toEqual([{ folder: ".", runner: "mocha", text: folderOf(out.result, ".").runners[0].issueText }]);
    expect(listIssueTexts(null)).toEqual([]);
    const supported = detectAndStoreTestRunner(fixture({ "pytest.ini": "[pytest]\n" }), { write: false });
    expect(supported.issueTexts).toEqual([]);
    const failed = detectAndStoreTestRunner(fixture({}), { detect: () => { throw new Error("boom"); } });
    expect(failed.issueTexts).toEqual([]);
  });

  it("listIssueReports returns one report per unsupported runner name across folders and none for supported runners", () => {
    const result = {
      folders: [
        { folder: ".", outcome: "several", runners: [
          { name: "vitest", supported: true },
          { name: "Mocha", supported: false, issueText: "Title: Support the Mocha test runner\n\n- Runner: Mocha" },
        ] },
        { folder: "web", outcome: "unsupported", runners: [{ name: "mocha", supported: false, issueText: "Title: Support the mocha test runner (web)" }] },
        { folder: "e2e", outcome: "unsupported", runners: [{ name: "playwright", supported: false, issueText: "Title: Support the playwright test runner" }] },
        { folder: "py", outcome: "supported", runners: [{ name: "pytest", supported: true }] },
      ],
    };
    expect(listIssueReports(result)).toEqual([
      {
        issueKey: "test-runner-unsupported:mocha",
        category: "test-runner-unsupported",
        title: "Support the Mocha test runner",
        body: "Title: Support the Mocha test runner\n\n- Runner: Mocha",
      },
      {
        issueKey: "test-runner-unsupported:playwright",
        category: "test-runner-unsupported",
        title: "Support the playwright test runner",
        body: "Title: Support the playwright test runner",
      },
    ]);
    const supportedOnly = detectAndStoreTestRunner(fixture({ "pytest.ini": "[pytest]\n" }), { write: false });
    expect(listIssueReports(supportedOnly.result)).toEqual([]);
    expect(listIssueReports(null)).toEqual([]);
    const real = detect(fixture({ "package.json": MOCHA_PKG }));
    expect(listIssueReports(real)).toEqual([{
      issueKey: "test-runner-unsupported:mocha",
      category: "test-runner-unsupported",
      title: "Support the mocha test runner",
      body: folderOf(real, ".").runners[0].issueText,
    }]);
  });

  it("describeTestRunnerResult names notes/issues.* and never a GitHub issue for unsupported, several and broken outcomes", () => {
    const unsupported = detect(fixture({ "package.json": MOCHA_PKG }));
    const several = detect(fixture({ "package.json": { name: "x", devDependencies: { vitest: "1.6.0", mocha: "10.2.0" } } }));
    const broken = detect(fixture({ "package.json": "{ not json", ".mocharc.json": "{}\n" }));
    expect([unsupported, several, broken].map((r) => folderOf(r, ".").outcome)).toEqual(["unsupported", "several", "broken"]);
    const mochaLines = [unsupported, several, broken].map((r) => describeTestRunnerResult(r).filter((l) => l.includes("mocha") && l.includes("rks sends nothing")));
    expect(mochaLines.map((ls) => ls.length)).toEqual([1, 1, 1]);
    const all = mochaLines.flat();
    expect(all.filter((l) => l.includes("notes/issues.*"))).toEqual(all);
    expect(all.filter((l) => /GitHub issue/.test(l))).toEqual([]);
    const everyLine = [unsupported, several, broken].flatMap((r) => describeTestRunnerResult(r));
    expect(everyLine.filter((l) => /GitHub issue/.test(l))).toEqual([]);
  });
});

describe("test-runner-detection — stored record", () => {
  it("a missing record means not checked yet; a stored record is current until a file it read changes", () => {
    const root = fixture({ "package.json": { name: "x", devDependencies: { vitest: "1.6.0" } } });
    expect(readTestRunnerRecord(root)).toEqual({ status: "not_checked", record: null, changed: [] });
    const out = detectAndStoreTestRunner(root);
    expect(out.stored).toEqual({ written: true, path: TEST_RUNNER_RECORD_REL });
    expect(readTestRunnerRecord(root).status).toBe("current");
    fs.appendFileSync(path.join(root, "package.json"), "\n\n");
    const later = readTestRunnerRecord(root);
    expect(later.status).toBe("out_of_date");
    expect(later.changed).toContain("package.json");
  });

  it("a failed detection is reported, never thrown, and stores nothing", () => {
    const root = fixture({});
    const out = detectAndStoreTestRunner(root, { detect: () => { throw new Error("boom"); } });
    expect(out).toMatchObject({ ok: false, result: null, error: "boom", stored: { written: false, reason: "detection_failed" } });
    expect(out.lines).toEqual(["Test runner detection failed: boom"]);
    expect(fs.existsSync(path.join(root, TEST_RUNNER_RECORD_REL))).toBe(false);
  });

  it("write: false (the doctor dry run) stores nothing", () => {
    const root = fixture({ "package.json": { name: "x", devDependencies: { vitest: "1.6.0" } } });
    const out = detectAndStoreTestRunner(root, { write: false });
    expect(out.ok).toBe(true);
    expect(out.stored).toEqual({ written: false, reason: "not_requested" });
    expect(fs.existsSync(path.join(root, ".rks"))).toBe(false);
  });

  it("a store failure is reported in the lines, not thrown", () => {
    const root = fixture({ "package.json": { name: "x" } });
    const out = detectAndStoreTestRunner(root, { store: () => ({ written: false, path: TEST_RUNNER_RECORD_REL, error: "EACCES" }) });
    expect(out.ok).toBe(true);
    expect(out.lines).toContain("The test runner result was not stored: EACCES");
  });
});

describe("test-runner-detection — preflight row", () => {
  it("is advisory: a project with no runner gives passed false, advisory true and a hint", () => {
    const row = buildTestRunnerCheck({ projectRoot: fixture({}), write: false });
    expect(row).toMatchObject({ name: "test_runner", passed: false, advisory: true });
    expect(typeof row.hint).toBe("string");
    expect(row.testRunner.folders[0].outcome).toBe("none");
  });

  it("passes for one supported runner per folder or a set testCommand, and not for an unsupported one", () => {
    const supported = buildTestRunnerCheck({ projectRoot: fixture({ "pytest.ini": "[pytest]\n" }), write: false });
    const commandSet = buildTestRunnerCheck({
      projectRoot: fixture({ ".rks/project.json": { testCommand: { cmd: "npx", args: ["mocha"] } }, "package.json": MOCHA_PKG }),
      write: false,
    });
    const unsupported = buildTestRunnerCheck({ projectRoot: fixture({ "package.json": MOCHA_PKG }), write: false });
    expect([supported.passed, commandSet.passed, unsupported.passed]).toEqual([true, true, false]);
    expect([supported.advisory, commandSet.advisory, unsupported.advisory]).toEqual([true, true, true]);
  });

  it("a detection failure is an advisory row with the error in detail", () => {
    const row = buildTestRunnerCheck({
      projectRoot: "/nonexistent-rks-fixture",
      run: () => ({ ok: false, result: null, stored: { written: false, reason: "detection_failed" }, lines: ["Test runner detection failed: boom"], error: "boom" }),
    });
    expect(row).toMatchObject({ name: "test_runner", passed: false, advisory: true, testRunner: null });
    expect(row.detail).toContain("boom");
  });
});

describe("test-runner-detection — hardening", () => {
  const rootRunners = (files) => folderOf(detect(fixture(files)), ".").runners.map((r) => r.name);
  const testScript = (body, extra = {}) => ({ "package.json": { name: "x", ...extra, scripts: { test: body } } });
  const recordAbs = (root) => path.join(root, TEST_RUNNER_RECORD_REL);
  const VITEST_PKG = { "package.json": { name: "x", devDependencies: { vitest: "1.6.0" } } };

  it("node --import tsx --test is detected as node:test", () => {
    const f = folderOf(detect(fixture(testScript("node --import tsx --test"))), ".");
    expect(f.runners.map((r) => r.name)).toEqual(["node:test"]);
    expect(f.runners[0].signs.map((s) => s.kind)).toEqual(["testScript"]);
  });

  it("node --experimental-vm-modules --test src is detected as node:test", () => {
    expect(rootRunners(testScript("node --experimental-vm-modules --test src"))).toEqual(["node:test"]);
  });

  it("tsx --test is detected as node:test", () => {
    expect(rootRunners(testScript("tsx --test"))).toEqual(["node:test"]);
  });

  it("node --test-reporter=spec without a standalone --test token is not node:test", () => {
    expect(rootRunners(testScript("node --test-reporter=spec other.js"))).not.toContain("node:test");
  });

  it("a shell separator ends the node command so node build.js && vitest is not node:test", () => {
    const names = rootRunners(testScript("node build.js && vitest"));
    expect(names).toContain("vitest");
    expect(names).not.toContain("node:test");
    // A standalone --test right after each separator, following a node command without it. With no
    // separator split these would all read as node:test (the token before the separator is an option).
    const bodies = ["node --version&& --test", "node --version|| --test", "node --version; --test", "node --version| --test", "node --version& --test", "node --version\n --test"];
    expect(bodies.map((b) => [b, rootRunners(testScript(b)).includes("node:test")])).toEqual(bodies.map((b) => [b, false]));
  });

  it("a test flag after the script file goes to the script, not to node", () => {
    expect(rootRunners(testScript("node build.js --test"))).not.toContain("node:test");
    expect(rootRunners(testScript("tsx src/run.ts --test"))).not.toContain("node:test");
  });

  it("a path-prefixed node or tsx command with the test flag is node:test", () => {
    expect(rootRunners(testScript("/usr/local/bin/node --test"))).toEqual(["node:test"]);
    expect(rootRunners(testScript("./node_modules/.bin/tsx --test"))).toEqual(["node:test"]);
  });

  it("a redirection is not a separator and does not end the options", () => {
    expect(rootRunners(testScript("node --import tsx 2>&1 --test"))).toEqual(["node:test"]);
    expect(rootRunners(testScript("node --test > out.txt"))).toEqual(["node:test"]);
  });

  it("vitest plus node --import tsx --test in one folder is several", () => {
    const f = folderOf(detect(fixture(testScript("node --import tsx --test", { devDependencies: { vitest: "1.6.0" } }))), ".");
    expect(f.outcome).toBe("several");
    expect(f.runners.map((r) => r.name)).toEqual(expect.arrayContaining(["node:test", "vitest"]));
  });

  it("a subfolder holding only tox.ini with a pytest section is checked and reports pytest", () => {
    const root = fixture({ "py/tox.ini": "[pytest]\naddopts = -q\n" });
    expect(findCandidateFolders(root).folders).toContain("py");
    expect(folderOf(detect(root), "py").runners.map((r) => r.name)).toEqual(["pytest"]);
  });

  it("a subfolder holding only a runner config file is checked", () => {
    const root = fixture({ "web/vitest.config.ts": "export default {};\n" });
    expect(findCandidateFolders(root).folders).toContain("web");
    expect(folderOf(detect(root), "web").runners.map((r) => r.name)).toEqual(["vitest"]);
  });

  it("a conftest.py added after the record was written makes the record out_of_date and is named in changed", () => {
    const root = fixture(VITEST_PKG);
    detectAndStoreTestRunner(root);
    expect(readTestRunnerRecord(root).status).toBe("current");
    fs.writeFileSync(path.join(root, "conftest.py"), "\n");
    const later = readTestRunnerRecord(root);
    expect(later.status).toBe("out_of_date");
    expect(later.changed).toContain("conftest.py");
  });

  it("a runner config file added after the record was written makes the record out_of_date and is named in changed", () => {
    const root = fixture(VITEST_PKG);
    detectAndStoreTestRunner(root);
    expect(readTestRunnerRecord(root).status).toBe("current");
    fs.writeFileSync(path.join(root, "jest.config.js"), "module.exports = {};\n");
    const later = readTestRunnerRecord(root);
    expect(later.status).toBe("out_of_date");
    expect(later.changed).toContain("jest.config.js");
  });

  it("a subfolder manifest added after the record was written makes the record out_of_date and is named in changed", () => {
    const root = fixture(VITEST_PKG);
    detectAndStoreTestRunner(root);
    expect(readTestRunnerRecord(root).status).toBe("current");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "package.json"), JSON.stringify({ name: "sub" }));
    const later = readTestRunnerRecord(root);
    expect(later.status).toBe("out_of_date");
    expect(later.changed).toContain("sub/package.json");
  });

  it("a record cut off by the folder limit stays current when no file changed", () => {
    const root = fixture({
      "a/package.json": { name: "a" },
      "b/package.json": { name: "b" },
      "c/package.json": { name: "c" },
    });
    const result = detect(root, { folderLimit: 2 });
    expect(result.truncated).toBe(true);
    expect(writeTestRunnerRecord(root, result).written).toBe(true);
    const out = readTestRunnerRecord(root);
    expect(out.status).toBe("current");
    expect(out.changed).toEqual([]);
  });

  it("a record that parses to null, a number, a string or an array is unreadable", () => {
    const root = fixture({});
    fs.mkdirSync(path.dirname(recordAbs(root)), { recursive: true });
    const contents = ["null", "42", "\"text\"", "[]"];
    const observed = contents.map((content) => {
      fs.writeFileSync(recordAbs(root), content);
      const out = readTestRunnerRecord(root);
      return { content, status: out.status, record: out.record, hasError: typeof out.error === "string" && out.error.length > 0 };
    });
    expect(observed).toEqual(contents.map((content) => ({ content, status: "unreadable", record: null, hasError: true })));
  });

  it("a record without a numeric folderLimit is unreadable, not judged with another limit", () => {
    const root = fixture({});
    fs.mkdirSync(path.dirname(recordAbs(root)), { recursive: true });
    const observed = [{ version: 1, inputs: [] }, { version: 1, inputs: [], folderLimit: "25" }].map((rec) => {
      fs.writeFileSync(recordAbs(root), JSON.stringify(rec));
      const out = readTestRunnerRecord(root);
      return [out.status, out.record, /folderLimit/.test(out.error || "")];
    });
    expect(observed).toEqual([["unreadable", null, true], ["unreadable", null, true]]);
  });

  it("the rescan reuses the record's maxDepth, and says so when it has to assume the default", () => {
    // A manifest at depth 2 is outside a record detected with maxDepth 1, so it is not new input.
    const root = fixture({ "a/b/package.json": { name: "deep" } });
    const shallow = detect(root, { maxDepth: 1 });
    expect(shallow.maxDepth).toBe(1);
    writeTestRunnerRecord(root, shallow);
    expect(readTestRunnerRecord(root)).toMatchObject({ status: "current", changed: [] });
    // An older record without maxDepth is checked with MAX_DEPTH, and the result says it assumed so.
    const { maxDepth, ...older } = detect(root);
    writeTestRunnerRecord(root, older);
    const out = readTestRunnerRecord(root);
    expect(out.status).toBe("current");
    expect(out.assumed).toEqual([expect.stringMatching(/^maxDepth \d+/)]);
  });

  it("a failed rescan is check_failed with the record kept, not unreadable", () => {
    const root = fixture(VITEST_PKG);
    detectAndStoreTestRunner(root);
    const realRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((p, ...rest) => {
      if (String(p).endsWith("test-runner-signs.json")) throw new Error("signs unreadable");
      return realRead.call(fs, p, ...rest);
    });
    const out = readTestRunnerRecord(root);
    expect(out.status).toBe("check_failed");
    expect(out.record).not.toBeNull();
    expect(out.changed).toEqual([]);
    expect(out.error).toMatch(/signs unreadable/);
  });

  it("a failed rescan after a recorded input changed is out_of_date with the error attached", () => {
    const root = fixture(VITEST_PKG);
    detectAndStoreTestRunner(root);
    fs.appendFileSync(path.join(root, "package.json"), "\n\n");
    const realRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((p, ...rest) => {
      if (String(p).endsWith("test-runner-signs.json")) throw new Error("signs unreadable");
      return realRead.call(fs, p, ...rest);
    });
    const out = readTestRunnerRecord(root);
    expect(out.status).toBe("out_of_date");
    expect(out.changed).toEqual(["package.json"]);
    expect(out.error).toMatch(/signs unreadable/);
  });

  it("a broken folder's preflight hint names the unreadable file, not testCommand", () => {
    const row = buildTestRunnerCheck({
      projectRoot: fixture({ ".rks/project.json": { testCommand: { cmd: "npx", args: ["vitest"] } }, "web/package.json": "{ not json" }),
      write: false,
    });
    expect(row.passed).toBe(false);
    expect(row.hint).toContain("web/package.json");
    expect(row.hint).not.toMatch(/testCommand/);
  });

  it("the preflight row fails on a broken folder even with testCommand declared", () => {
    const row = buildTestRunnerCheck({
      projectRoot: fixture({ ".rks/project.json": { testCommand: { cmd: "npx", args: ["vitest"] } }, "package.json": "{ not json" }),
      write: false,
    });
    expect(row.testRunner.declared).not.toBeNull();
    expect(row.testRunner.folders[0].outcome).toBe("broken");
    expect(row.passed).toBe(false);
  });
});

// backlog.fix.test-runner-detector-import-guard — a static import guard that covers what the
// detector actually loads. Every module it inspects (fixtures included) is READ AS TEXT ONLY:
// nothing here imports, requires or executes a fixture module.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const READER = path.join(REPO_ROOT, "packages/hooks/lib/project-command-reader.mjs");
const PROJECT_TEST_COMMAND = path.join(REPO_ROOT, "packages/hooks/lib/project-test-command.mjs");
// An optional subpath is allowed, so subpath builtins such as node:dns/promises are reported too.
const FORBIDDEN_MODULE = /^(node:)?(http|https|http2|net|tls|dgram|dns|child_process)(\/.*)?$/;

/**
 * Every module specifier a source text loads: `from "x"` (static import and re-export), bare
 * side-effect `import "x"`, dynamic `import("x")`, `require("x")`, `createRequire(...)("x")`,
 * and a call to any identifier bound to `createRequire(...)`. The createRequire argument may hold one
 * level of nested parentheses (e.g. `createRequire(fileURLToPath(import.meta.url))("x")`).
 *
 * Known limits — this is a text scan, not a parser: it does not see template-literal specifiers
 * (import(`x`)), specifiers built at run time, a createRequire imported under another name
 * (import { createRequire as cr }), deeper nesting inside the createRequire argument, or
 * process.getBuiltinModule("x"). It may also over-report a quoted specifier inside a comment.
 */
function collectSpecifiers(src) {
  const q = String.raw`["']([^"']+)["']`;
  const patterns = [
    new RegExp(String.raw`\bfrom\s*${q}`, "g"),
    new RegExp(String.raw`\bimport\s*${q}`, "g"),
    new RegExp(String.raw`\bimport\s*\(\s*${q}\s*\)`, "g"),
    new RegExp(String.raw`\brequire\s*\(\s*${q}\s*\)`, "g"),
    new RegExp(String.raw`\bcreateRequire\s*\((?:[^()]|\([^()]*\))*\)\s*\(\s*${q}\s*\)`, "g"),
  ];
  const requireAliases = [...src.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*(?:[\w$.]+\.)?createRequire\s*\(/g)].map((m) => m[1]);
  for (const alias of requireAliases) {
    patterns.push(new RegExp(String.raw`(?<![\w$.])${alias.replace(/\$/g, "\\$")}\s*\(\s*${q}\s*\)`, "g"));
  }
  const out = [];
  for (const re of patterns) for (const m of src.matchAll(re)) out.push(m[1]);
  return [...new Set(out)];
}

const isLocalRelative = (s) => s.startsWith("./") || s.startsWith("../");

/** Checks a module and, one level down, every local relative module it loads. */
function importGuard(entryFile) {
  const walked = [];
  const violations = [];
  const check = (file) => {
    walked.push(file);
    const specifiers = collectSpecifiers(fs.readFileSync(file, "utf8"));
    for (const s of specifiers) if (FORBIDDEN_MODULE.test(s)) violations.push({ file, specifier: s });
    return specifiers;
  };
  for (const s of check(entryFile)) {
    if (isLocalRelative(s)) check(path.resolve(path.dirname(entryFile), s));
  }
  return { walked, violations };
}

function fixtureModules(files) {
  const root = makeTempDir("rks-import-guard");
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

describe("test-runner-detection — import guard", () => {
  it("project-command-reader.mjs exports PROJECT_COMMAND_KEYS and readProjectCommand and imports only fs and path", async () => {
    const reader = await import("../../packages/hooks/lib/project-command-reader.mjs");
    expect(reader.PROJECT_COMMAND_KEYS).toEqual(["testCommand", "commitTestCommand"]);
    expect(typeof reader.readProjectCommand).toBe("function");
    expect(collectSpecifiers(fs.readFileSync(READER, "utf8")).sort()).toEqual(["fs", "path"]);
  });

  it("project-test-command.mjs re-exports the reader's bindings by identity and no longer defines them", async () => {
    const reader = await import("../../packages/hooks/lib/project-command-reader.mjs");
    const ptc = await import("../../packages/hooks/lib/project-test-command.mjs");
    expect(ptc.PROJECT_COMMAND_KEYS).toBe(reader.PROJECT_COMMAND_KEYS);
    expect(ptc.readProjectCommand).toBe(reader.readProjectCommand);
    const src = fs.readFileSync(PROJECT_TEST_COMMAND, "utf8");
    expect(src).toMatch(/import\s*\{\s*PROJECT_COMMAND_KEYS\s*,\s*readProjectCommand\s*\}\s*from\s*["']\.\/project-command-reader\.mjs["']/);
    expect(src).not.toMatch(/\bconst\s+PROJECT_COMMAND_KEYS\b/);
    expect(src).not.toMatch(/\bfunction\s+readProjectCommand\b/);
  });

  it("the detector imports readProjectCommand from project-command-reader.mjs and not from project-test-command.mjs", () => {
    const src = fs.readFileSync(DETECTOR, "utf8");
    expect(src).toContain('import { readProjectCommand } from "../../../hooks/lib/project-command-reader.mjs";');
    expect(src).not.toContain("project-test-command.mjs");
  });

  it("reports a bare side-effect import of node:net", () => {
    const root = fixtureModules({ "entry.mjs": 'import "node:net";\nexport const x = 1;\n' });
    const { violations } = importGuard(path.join(root, "entry.mjs"));
    expect(violations).toEqual([{ file: path.join(root, "entry.mjs"), specifier: "node:net" }]);
  });

  it("reports child_process loaded through createRequire", () => {
    const root = fixtureModules({
      "direct.mjs": 'import { createRequire } from "node:module";\nconst cp = createRequire(import.meta.url)("child_process");\nexport { cp };\n',
      "aliased.mjs": 'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nconst cp = req("child_process");\nexport { cp };\n',
      "nested.mjs": 'import { createRequire } from "node:module";\nimport { fileURLToPath } from "node:url";\nconst cp = createRequire(fileURLToPath(import.meta.url))("child_process");\nexport { cp };\n',
    });
    for (const name of ["direct.mjs", "aliased.mjs", "nested.mjs"]) {
      expect(importGuard(path.join(root, name)).violations).toEqual([{ file: path.join(root, name), specifier: "child_process" }]);
    }
  });

  it("reports a forbidden import one local relative import down", () => {
    const root = fixtureModules({
      "entry.mjs": 'import { run } from "./lib/runner.mjs";\nexport { run };\n',
      "lib/runner.mjs": 'import { spawnSync } from "child_process";\nexport const run = () => spawnSync;\n',
    });
    const { walked, violations } = importGuard(path.join(root, "entry.mjs"));
    expect(walked).toEqual([path.join(root, "entry.mjs"), path.join(root, "lib/runner.mjs")]);
    expect(violations).toEqual([{ file: path.join(root, "lib/runner.mjs"), specifier: "child_process" }]);
  });

  it("still reports a from import and a dynamic import of forbidden modules", () => {
    const root = fixtureModules({
      "entry.mjs": 'import { execSync } from "child_process";\nexport const get = () => import("node:https");\nexport { execSync };\n',
    });
    const file = path.join(root, "entry.mjs");
    expect(importGuard(file).violations).toEqual([
      { file, specifier: "child_process" },
      { file, specifier: "node:https" },
    ]);
    const sub = fixtureModules({ "entry.mjs": 'import { resolve } from "node:dns/promises";\nexport { resolve };\n' });
    const subFile = path.join(sub, "entry.mjs");
    expect(importGuard(subFile).violations).toEqual([{ file: subFile, specifier: "node:dns/promises" }]);
  });

  it("reports nothing for a clean fixture whose local import is also clean", () => {
    const root = fixtureModules({
      "entry.mjs": 'import fs from "fs";\nimport path from "path";\nimport { read } from "./clean.mjs";\nexport { fs, path, read };\n',
      "clean.mjs": 'import fs from "fs";\nexport const read = (p) => fs.readFileSync(p, "utf8");\n',
    });
    const { walked, violations } = importGuard(path.join(root, "entry.mjs"));
    expect(walked).toEqual([path.join(root, "entry.mjs"), path.join(root, "clean.mjs")]);
    expect(violations).toEqual([]);
  });

  it("reports child_process for the real project-test-command.mjs", () => {
    const { violations } = importGuard(PROJECT_TEST_COMMAND);
    expect(violations.map((v) => v.specifier)).toContain("child_process");
    expect(violations.find((v) => v.specifier === "child_process").file).toBe(PROJECT_TEST_COMMAND);
  });

  it("the real detector and its local relative imports one level down report no violation", () => {
    const { walked, violations } = importGuard(DETECTOR);
    expect(walked).toContain(READER);
    expect(violations).toEqual([]);
  });
});
