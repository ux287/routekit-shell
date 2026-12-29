/**
 * backlog.feat.plan-ready-runs-authoring-guards: rks_plan_ready (runPlanReadyTool), readPlanReadyGate (the gate
 * rks_arch_verdict and rks_test_block_check run) and findAuthoringGuardIssues run the guards .rks/project.json
 * lists under fullSuiteGate.authoringGuards on a story's targets as they will be once built.
 *
 * Every fixture project is a temp directory holding a copy of the real triage guard module and a minimal triage
 * test with a VERDICTS map. The telemetry specifier, fences, the create directive, edit markers and headings are
 * built by concatenation, so this file holds no quoted telemetry specifier (the triage walker scans it) and can
 * itself sit in a story's fenced create block. No test here spawns a process directly: the guards run inside the
 * code under test, which bounds each child with AUTHORING_GUARD_TIMEOUT_MS.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  runPlanReadyTool,
  buildAuthoredTargetContents,
  findAuthoringGuardIssues,
  findCreateTargetNoAuthorableBlockIssues,
  findCreateTestBlockStaticAnalysisIssues,
  findAuthoredEditOverlapIssues,
  findAnchorOnlyEditTargetIssues,
  findCreateBlockFenceCutShortIssues,
  findRequiredTestNotAuthoredIssues,
  findServerImportParityIssues,
} from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { findAnchoredLocationUneditedIssues } from "../../packages/mcp-rks/src/server/plan-quality.mjs";
import { readPlanReadyGate } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";
import { resolveAuthoringGuards, runAuthoringGuards } from "../../packages/mcp-rks/src/server/authoring-guards.mjs";
import { resolveFullSuiteGateConfig } from "../../packages/mcp-rks/src/exec/full-suite-gate.mjs";
import { checkAuthoredFiles } from "../_helpers/telemetry-mock-triage.mjs";
import { TOOL_DESCRIPTION } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GUARD_ID = "telemetry-mock-triage";
const GUARD_MODULE = "tests/_helpers/telemetry-mock-triage.mjs";
const TRIAGE = "tests/unit/telemetry-global-mock-triage.test.mjs";
const STORY = "backlog.test-authoring-guard";
const SPEC = ["@routekit", "telemetry"].join("/");
const FENCE = "`" + "`" + "`";
const DIRECTIVE = "// CREATE" + " FILE: ";
const SR_SEARCH = "@@" + "SEARCH";
const SR_REPLACE = "@@" + "REPLACE";
const SR_END = "@@" + "END";
const H3 = "#" + "## ";

const NEW_TEST = "tests/unit/new-consumer.test.mjs";
const EXISTING = "tests/unit/existing.test.mjs";
const VITEST_IMPORT = 'import { it, expect } from "vitest";';
const BARREL_IMPORT = "import { ensureTelemetryStorage } from '" + SPEC + "';";
const MOCK_LINE = "vi.mock('" + SPEC + "', () => ({}));";
const NEW_TEST_LINES = ['import { it, expect, vi } from "vitest";', MOCK_LINE, 'it("adds", () => { expect(1 + 1).toBe(2); });'];

const guardConfig = (guards) => ({ fullSuiteGate: { enabled: true, authoringGuards: guards, testPaths: [TRIAGE] } });
const TRIAGE_GUARD = guardConfig([{ id: GUARD_ID, module: GUARD_MODULE }]);
const NO_GUARD_KEY = { fullSuiteGate: { enabled: true, testPaths: [TRIAGE] } };

const roots = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const r of roots.splice(0)) {
    try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function triageSource(keys) {
  const lines = [VITEST_IMPORT, "", "const VERDICTS = {"];
  for (const k of keys) lines.push("  '" + k + "':", "    'Fixture verdict reason for " + k + ".',");
  lines.push("};", "", 'it("fixture", () => { expect(Object.keys(VERDICTS).length).toBeGreaterThan(-1); });', "");
  return lines.join("\n");
}

function makeRoot({ config = TRIAGE_GUARD, verdictKeys = [], files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-authoring-guard-"));
  roots.push(root);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  if (config !== null) write(".rks/project.json", JSON.stringify(config, null, 2) + "\n");
  write(GUARD_MODULE, fs.readFileSync(path.join(REPO_ROOT, GUARD_MODULE), "utf8"));
  write(TRIAGE, triageSource(verdictKeys));
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  return root;
}

function editBlock(file, search, replace) {
  return [H3 + file, "", SR_SEARCH, search, SR_REPLACE, replace, SR_END, ""].join("\n");
}

function createBlock(file, lines) {
  return [H3 + "Create directive", "", DIRECTIVE + file, FENCE + "js", ...lines, FENCE, ""].join("\n");
}

function storyBody(blocks) {
  return ["## Problem", "", "Fixture.", "", ...blocks].join("\n");
}

function writeStory(root, targets, blocks) {
  const fm = ["---", 'id: "' + STORY + '"', 'title: "Authoring guard fixture"', 'phase: "ready"', "targetFiles:"];
  for (const t of targets) fm.push('  - path: "' + t.path + '"', '    op: "' + t.op + '"');
  fm.push("testRequirements:", '  - "Test something"', "---", "");
  const notePath = path.join(root, "notes", STORY + ".md");
  fs.writeFileSync(notePath, [...fm, storyBody(blocks)].join("\n"));
  return notePath;
}

const planReady = (root) => runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
const guardIssues = (issues) => (issues || []).filter((i) => String(i.check).startsWith("authoring_guard"));
const rooted = (value, root) => JSON.parse(JSON.stringify(value).split(root).join("<root>"));

describe("plan-ready authoring guards", () => {
  it("AC1 a new test file create block that vi.mocks the telemetry barrel with no VERDICTS key is refused by plan_ready and the ARCH gate", async () => {
    const root = makeRoot({ verdictKeys: ["tests/unit/other.test.mjs"] });
    const notePath = writeStory(root, [{ path: NEW_TEST, op: "create" }], [createBlock(NEW_TEST, NEW_TEST_LINES)]);
    const res = await planReady(root);
    const gate = readPlanReadyGate({ projectRoot: root, notePath });
    expect(res.ready).toBe(false);
    expect(guardIssues(res.issues).map((i) => ({ check: i.check, file: i.file, guard: i.guard }))).toEqual([
      { check: "authoring_guard", file: NEW_TEST, guard: GUARD_ID },
    ]);
    expect(guardIssues(gate.gateIssues).map((g) => ({ check: g.check, file: g.file }))).toEqual([
      { check: "authoring_guard", file: NEW_TEST },
    ]);
  });

  it("AC2 an authored edit adding a telemetry barrel import to an existing scanned test file is reported for that path", async () => {
    const root = makeRoot({ files: { [EXISTING]: VITEST_IMPORT + "\n" } });
    writeStory(root, [{ path: EXISTING, op: "edit" }], [editBlock(EXISTING, VITEST_IMPORT, VITEST_IMPORT + "\n" + BARREL_IMPORT)]);
    const res = await planReady(root);
    expect(guardIssues(res.issues).map((i) => [i.check, i.file, i.guard])).toEqual([["authoring_guard", EXISTING, GUARD_ID]]);
  });

  it("AC3 an authored VERDICTS key for the file in the triage test clears the issue", async () => {
    const root = makeRoot({ files: { [EXISTING]: VITEST_IMPORT + "\n" } });
    writeStory(root, [{ path: EXISTING, op: "edit" }, { path: TRIAGE, op: "edit" }], [
      editBlock(EXISTING, VITEST_IMPORT, VITEST_IMPORT + "\n" + BARREL_IMPORT),
      editBlock(TRIAGE, "const VERDICTS = {", "const VERDICTS = {\n  '" + EXISTING + "':\n    'Reads the stub on purpose.',"),
    ]);
    const res = await planReady(root);
    expect(guardIssues(res.issues)).toEqual([]);
  });

  it("AC4 removing the only telemetry import while the VERDICTS key stays is reported as a stale entry", async () => {
    const root = makeRoot({ verdictKeys: [EXISTING], files: { [EXISTING]: VITEST_IMPORT + "\n" + BARREL_IMPORT + "\n" } });
    writeStory(root, [{ path: EXISTING, op: "edit" }], [editBlock(EXISTING, BARREL_IMPORT, "const removed = true;")]);
    const res = await planReady(root);
    const found = guardIssues(res.issues);
    expect(found.map((i) => [i.check, i.file])).toEqual([["authoring_guard", EXISTING]]);
    expect(found[0].message).toContain("no longer needs one");
  });

  it("AC5 files that consume no mocked specifier or escape every one they consume are not reported", async () => {
    const PLAIN = "tests/unit/plain.test.mjs";
    const UNMOCKED = "tests/unit/unmocked.test.mjs";
    const DO_UNMOCKED = "tests/unit/do-unmocked.test.mjs";
    const ACTUAL = "tests/unit/actual.test.mjs";
    const base = VITEST_IMPORT + "\n";
    const root = makeRoot({ files: { [PLAIN]: base, [UNMOCKED]: base, [DO_UNMOCKED]: base, [ACTUAL]: base } });
    const targets = [PLAIN, UNMOCKED, DO_UNMOCKED, ACTUAL].map((p) => ({ path: p, op: "edit" }));
    writeStory(root, targets, [
      editBlock(PLAIN, VITEST_IMPORT, VITEST_IMPORT + "\nconst n = 1;"),
      editBlock(UNMOCKED, VITEST_IMPORT, VITEST_IMPORT + "\nvi.unmock('" + SPEC + "');\n" + BARREL_IMPORT),
      editBlock(DO_UNMOCKED, VITEST_IMPORT, VITEST_IMPORT + "\nvi.doUnmock('" + SPEC + "');\n" + BARREL_IMPORT),
      editBlock(ACTUAL, VITEST_IMPORT, VITEST_IMPORT + "\nconst real = await vi.importActual('" + SPEC + "');"),
    ]);
    const res = await planReady(root);
    expect(guardIssues(res.issues)).toEqual([]);
  });

  it("AC6 with no guard configured findAuthoringGuardIssues returns an empty list and spawns nothing", () => {
    const input = { frontmatter: { id: STORY, targetFiles: [{ path: NEW_TEST, op: "create" }] }, body: storyBody([createBlock(NEW_TEST, NEW_TEST_LINES)]) };
    const noFile = makeRoot({ config: null });
    const noKey = makeRoot({ config: NO_GUARD_KEY });
    const configured = makeRoot();
    const idle = vi.fn();
    const results = [noFile, noKey].map((projectRoot) => findAuthoringGuardIssues({ ...input, projectRoot, spawn: idle }));
    const live = vi.fn(() => ({ status: 0, stdout: JSON.stringify({ findings: [], unseen: [] }), stderr: "" }));
    const control = findAuthoringGuardIssues({ ...input, projectRoot: configured, spawn: live });
    expect(results).toEqual([[], []]);
    expect(idle).not.toHaveBeenCalled();
    expect(control).toEqual([]);
    expect(live).toHaveBeenCalledTimes(1);
  });

  it("AC6 with no guard configured plan_ready and the ARCH gate report only the pre-existing checks", async () => {
    const root = makeRoot({ config: NO_GUARD_KEY });
    const frontmatter = { id: STORY, phase: "ready", targetFiles: [{ path: NEW_TEST, op: "create" }] };
    const body = storyBody([createBlock(NEW_TEST, NEW_TEST_LINES)]);
    writeStory(root, frontmatter.targetFiles, [createBlock(NEW_TEST, NEW_TEST_LINES)]);
    const input = { frontmatter, body, projectRoot: root };
    // Every pre-existing predicate readPlanReadyGate composes, in its order: the concat terms, then the
    // anchored_location_unedited push, then the server_import_parity push.
    const expected = findCreateTargetNoAuthorableBlockIssues(input).concat(
      findCreateTestBlockStaticAnalysisIssues(input),
      findAuthoredEditOverlapIssues(input),
      findAnchorOnlyEditTargetIssues(input),
      findCreateBlockFenceCutShortIssues(input),
      findRequiredTestNotAuthoredIssues(input),
      findAnchoredLocationUneditedIssues(input),
      findServerImportParityIssues(input),
    );
    const gate = readPlanReadyGate({ projectRoot: root, parsed: { data: frontmatter, content: body } });
    const res = await planReady(root);
    expect(gate.issues).toEqual(expected);
    expect(guardIssues(res.issues)).toEqual([]);
  });

  it("AC7 a guard that could not run yields one authoring_guard_error naming its id and module", () => {
    const files = [{ path: NEW_TEST, content: NEW_TEST_LINES.join("\n") }];
    const incomplete = [{ path: "tests/unit/unbuilt.test.mjs", reason: "search_not_found" }];
    const okModule = "tests/_helpers/ok-guard.mjs";
    const okSource = "export function checkAuthoredFiles() { return []; }\n";
    const cases = [
      { id: "missing", module: "tests/_helpers/missing-guard.mjs", source: null },
      { id: "throws", module: "tests/_helpers/throwing-guard.mjs", source: 'export function checkAuthoredFiles() { throw new Error("guard exploded"); }\n' },
      { id: "exits", module: "tests/_helpers/exiting-guard.mjs", source: "export function checkAuthoredFiles() { process.exit(3); }\n" },
      { id: "malformed", module: "tests/_helpers/malformed-guard.mjs", source: "export function checkAuthoredFiles() { return [{ file: 1 }]; }\n" },
      { id: "scope-throws", module: "tests/_helpers/scope-throwing-guard.mjs", source: 'export function checkAuthoredFiles() { return []; }\nexport function scansPath() { throw new Error("scope exploded"); }\n' },
      { id: "scope-not-boolean", module: "tests/_helpers/scope-string-guard.mjs", source: 'export function checkAuthoredFiles() { return []; }\nexport function scansPath() { return "yes"; }\n' },
      { id: "timeout", module: okModule, source: okSource, spawn: () => ({ error: new Error("spawnSync node ETIMEDOUT"), status: null, signal: "SIGTERM", stdout: "", stderr: "" }) },
      { id: "not-json", module: okModule, source: okSource, spawn: () => ({ status: 0, stdout: "not json", stderr: "" }) },
      { id: "unseen-malformed", module: okModule, source: okSource, spawn: () => ({ status: 0, stdout: JSON.stringify({ findings: [], unseen: [1] }), stderr: "" }) },
    ];
    const shapes = cases.map((c) => {
      const extra = c.source === null ? {} : { [c.module]: c.source };
      const projectRoot = makeRoot({ config: guardConfig([{ id: c.id, module: c.module }]), files: extra });
      const issues = runAuthoringGuards({ projectRoot, files, incomplete, ...(c.spawn ? { spawn: c.spawn } : {}) });
      return issues.map((i) => [i.check, i.guard, i.file, String(i.message).includes(c.id) && String(i.message).includes(c.module)]);
    });
    expect(shapes).toEqual(cases.map((c) => [["authoring_guard_error", c.id, c.module, true]]));
  });

  it("AC7 a malformed authoringGuards key yields one authoring_guard_misconfigured issue", () => {
    const values = [
      "nope",
      [{ module: GUARD_MODULE }],
      [{ id: GUARD_ID }],
      [{ id: GUARD_ID, module: "/abs/guard.mjs" }],
      [{ id: GUARD_ID, module: "../outside/guard.mjs" }],
    ];
    const spawn = vi.fn();
    const shapes = values.map((value) => {
      const projectRoot = makeRoot({ config: guardConfig(value) });
      return runAuthoringGuards({ projectRoot, files: [], spawn }).map((i) => [i.check, i.file]);
    });
    expect(shapes).toEqual(values.map(() => [["authoring_guard_misconfigured", ".rks/project.json"]]));
    // An existing .rks/project.json that does not parse is misconfigured, never "no guards": a corrupt config
    // must not silently turn every guard off. The message carries no file content.
    const corrupt = makeRoot({ config: null, files: { [".rks/project.json"]: "{ this is not json\n" } });
    const corruptConfig = resolveAuthoringGuards(corrupt);
    expect(corruptConfig.guards).toEqual([]);
    expect(corruptConfig.misconfigured).toContain("could not be read or parsed");
    expect(corruptConfig.misconfigured).not.toContain("this is not json");
    expect(runAuthoringGuards({ projectRoot: corrupt, files: [], spawn }).map((i) => [i.check, i.file])).toEqual([["authoring_guard_misconfigured", ".rks/project.json"]]);
    const corruptInput = { frontmatter: { id: STORY, targetFiles: [{ path: NEW_TEST, op: "create" }] }, body: storyBody([createBlock(NEW_TEST, NEW_TEST_LINES)]), projectRoot: corrupt, spawn };
    expect(findAuthoringGuardIssues(corruptInput).map((i) => [i.check, i.file])).toEqual([["authoring_guard_misconfigured", ".rks/project.json"]]);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("AC8 a protected target is not read and not passed to a guard", async () => {
    const PROTECTED_TEST = "tests/unit/secrets/leak.test.mjs";
    const CONTROL = "tests/unit/control.test.mjs";
    const UNANCHORED = "tests/unit/unanchored.test.mjs";
    const ENV_EXAMPLE = "." + "env.example";
    const DOC = "docs/unanchored.md";
    const base = VITEST_IMPORT + "\n";
    const byPath = (a, b) => (a.path < b.path ? -1 : 1);
    const root = makeRoot({ files: { [PROTECTED_TEST]: base, [CONTROL]: base, [UNANCHORED]: base, [ENV_EXAMPLE]: "KEY=\n", [DOC]: "Doc.\n" } });
    const targets = [PROTECTED_TEST, CONTROL, UNANCHORED, ENV_EXAMPLE, DOC].map((p) => ({ path: p, op: "edit" }));
    const blocks = [
      editBlock(UNANCHORED, "const absent = 0;", BARREL_IMPORT),
      editBlock(PROTECTED_TEST, VITEST_IMPORT, VITEST_IMPORT + "\n" + BARREL_IMPORT),
      editBlock(CONTROL, VITEST_IMPORT, VITEST_IMPORT + "\n" + BARREL_IMPORT),
      editBlock(ENV_EXAMPLE, "KEY=", "KEY=\nOTHER="),
      editBlock(DOC, "Absent line.", "Present line."),
    ];
    const notePath = writeStory(root, targets, blocks);
    const readSpy = vi.spyOn(fs, "readFileSync");
    const built = buildAuthoredTargetContents({ frontmatter: { id: STORY, targetFiles: targets }, body: storyBody(blocks), projectRoot: root });
    const protectedReads = readSpy.mock.calls.filter(([p]) => String(p).includes(path.sep + "secrets" + path.sep) || String(p).endsWith(path.sep + ENV_EXAMPLE));
    readSpy.mockRestore();
    const res = await planReady(root);
    const gate = readPlanReadyGate({ projectRoot: root, notePath });
    const filesFor = (issues, check) => guardIssues(issues).filter((i) => i.check === check).map((i) => i.file).sort();
    const incompleteIssues = guardIssues(res.issues).filter((i) => i.check === "authoring_guard_incomplete");
    expect(built.files.map((f) => f.path)).toEqual([CONTROL]);
    expect([...built.incomplete].sort(byPath)).toEqual([
      { path: ENV_EXAMPLE, reason: "protected" },
      { path: DOC, reason: "search_not_found" },
      { path: PROTECTED_TEST, reason: "protected" },
      { path: UNANCHORED, reason: "search_not_found" },
    ]);
    expect(protectedReads).toEqual([]);
    expect(filesFor(res.issues, "authoring_guard")).toEqual([CONTROL]);
    expect(filesFor(res.issues, "authoring_guard_incomplete")).toEqual([PROTECTED_TEST, UNANCHORED]);
    expect(guardIssues(res.issues)).toHaveLength(3);
    expect(filesFor(gate.gateIssues, "authoring_guard")).toEqual([CONTROL]);
    expect(filesFor(gate.gateIssues, "authoring_guard_incomplete")).toEqual([PROTECTED_TEST, UNANCHORED]);
    expect(guardIssues(gate.gateIssues)).toHaveLength(3);
    expect(incompleteIssues.map((i) => [i.file, i.reason, i.guards]).sort((a, b) => (a[0] < b[0] ? -1 : 1))).toEqual([
      [PROTECTED_TEST, "protected", [GUARD_ID]],
      [UNANCHORED, "search_not_found", [GUARD_ID]],
    ]);
    expect(JSON.stringify(incompleteIssues)).not.toContain("ensureTelemetryStorage");
    expect(JSON.stringify(incompleteIssues)).not.toContain("const absent");
    expect(JSON.stringify(incompleteIssues)).not.toContain("OTHER=");

    // not_a_file and no_authored_content on scanned paths: a directory as an edit target, and an absent
    // op: edit target with no create block. Both are reported by findAuthoringGuardIssues, the predicate
    // rks_plan_ready and readPlanReadyGate both call.
    const DIR_TARGET = "tests/unit/dir-target.test.mjs";
    const ABSENT = "tests/unit/absent.test.mjs";
    const shapeInput = {
      frontmatter: { id: STORY, targetFiles: [{ path: DIR_TARGET, op: "edit" }, { path: ABSENT, op: "edit" }] },
      body: storyBody([editBlock(DIR_TARGET, VITEST_IMPORT, VITEST_IMPORT + "\n" + BARREL_IMPORT)]),
      projectRoot: makeRoot({ files: { [DIR_TARGET + "/inner.txt"]: base } }),
    };
    expect([...buildAuthoredTargetContents(shapeInput).incomplete].sort(byPath)).toEqual([
      { path: ABSENT, reason: "no_authored_content" },
      { path: DIR_TARGET, reason: "not_a_file" },
    ]);
    expect(findAuthoringGuardIssues(shapeInput).map((i) => [i.check, i.file, i.reason]).sort((a, b) => (a[1] < b[1] ? -1 : 1))).toEqual([
      ["authoring_guard_incomplete", ABSENT, "no_authored_content"],
      ["authoring_guard_incomplete", DIR_TARGET, "not_a_file"],
    ]);

    // A guard module that exports no scansPath is taken to read every incomplete target (fail closed).
    const UNSCOPED = "tests/_helpers/unscoped-guard.mjs";
    const unscopedRoot = makeRoot({
      config: guardConfig([{ id: "unscoped", module: UNSCOPED }]),
      files: { [UNSCOPED]: "export function checkAuthoredFiles() { return []; }\n" },
    });
    const unscoped = runAuthoringGuards({
      projectRoot: unscopedRoot,
      files: [],
      incomplete: [{ path: ENV_EXAMPLE, reason: "protected" }, { path: DOC, reason: "search_not_found" }],
    });
    expect(unscoped.map((i) => [i.check, i.file, i.reason])).toEqual([
      ["authoring_guard_incomplete", ENV_EXAMPLE, "protected"],
      ["authoring_guard_incomplete", DOC, "search_not_found"],
    ]);

    // readRepoFile refuses a protected path and an incomplete target without reading either, and both
    // refused paths are reported (scansPath returns false, so only the reads put them in unseen).
    const PROBE = "tests/_helpers/probe-guard.mjs";
    const TOKEN = "secrets/token.txt";
    const UNBUILT = "tests/unit/unbuilt.test.mjs";
    const probeSource = "export function checkAuthoredFiles({ readRepoFile }) { return ['" + TOKEN + "', '" + UNBUILT + "'].filter((rel) => readRepoFile(rel) !== null).map((rel) => ({ file: rel, message: 'read ' + readRepoFile(rel) })); }\nexport function scansPath() { return false; }\n";
    const probeRoot = makeRoot({ config: guardConfig([{ id: "probe", module: PROBE }]), files: { [PROBE]: probeSource, [TOKEN]: "fixture-token\n", [UNBUILT]: "on-disk-unbuilt\n" } });
    const probe = runAuthoringGuards({ projectRoot: probeRoot, files: [], incomplete: [{ path: UNBUILT, reason: "search_not_found" }] });
    expect(probe.map((i) => [i.check, i.file, i.reason])).toEqual([
      ["authoring_guard_incomplete", TOKEN, "protected"],
      ["authoring_guard_incomplete", UNBUILT, "search_not_found"],
    ]);
    expect(JSON.stringify(probe)).not.toContain("fixture-token");
    expect(JSON.stringify(probe)).not.toContain("on-disk-unbuilt");
  });

  it("AC8 an authored SEARCH that matches more than once where it is applied is reported as search_not_unique", () => {
    const TWICE = "tests/unit/twice.test.mjs";
    const SEQUENTIAL = "tests/unit/sequential.test.mjs";
    const root = makeRoot({
      files: {
        [TWICE]: VITEST_IMPORT + "\n" + VITEST_IMPORT + "\n",
        [SEQUENTIAL]: VITEST_IMPORT + "\nconst a = 1;\n",
      },
    });
    const targets = [TWICE, SEQUENTIAL].map((p) => ({ path: p, op: "edit" }));
    // SEQUENTIAL: the second SEARCH occurs once in the file on disk, but the first edit adds a second copy, so
    // applySearchReplace, which matches each edit against the content as edited so far, would refuse it.
    const sequentialBlock = [
      H3 + SEQUENTIAL,
      "",
      SR_SEARCH, VITEST_IMPORT, SR_REPLACE, VITEST_IMPORT + "\nconst a = 1;", SR_END,
      "",
      SR_SEARCH, "const a = 1;", SR_REPLACE, "const a = 2;", SR_END,
      "",
    ].join("\n");
    const blocks = [editBlock(TWICE, VITEST_IMPORT, VITEST_IMPORT + "\n" + BARREL_IMPORT), sequentialBlock];
    const input = { frontmatter: { id: STORY, targetFiles: targets }, body: storyBody(blocks), projectRoot: root };
    const built = buildAuthoredTargetContents(input);
    expect(built.files).toEqual([]);
    expect([...built.incomplete].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: SEQUENTIAL, reason: "search_not_unique" },
      { path: TWICE, reason: "search_not_unique" },
    ]);
    const issues = findAuthoringGuardIssues(input);
    expect(issues.map((i) => [i.check, i.file, i.reason, i.guards]).sort((a, b) => (a[1] < b[1] ? -1 : 1))).toEqual([
      ["authoring_guard_incomplete", SEQUENTIAL, "search_not_unique", [GUARD_ID]],
      ["authoring_guard_incomplete", TWICE, "search_not_unique", [GUARD_ID]],
    ]);
    expect(JSON.stringify(issues)).not.toContain("ensureTelemetryStorage");

    // Control: the same edit against a file where its SEARCH occurs once is built in full.
    const ONCE = "tests/unit/once.test.mjs";
    const onceInput = {
      frontmatter: { id: STORY, targetFiles: [{ path: ONCE, op: "edit" }] },
      body: storyBody([editBlock(ONCE, VITEST_IMPORT, VITEST_IMPORT + "\n" + BARREL_IMPORT)]),
      projectRoot: makeRoot({ files: { [ONCE]: VITEST_IMPORT + "\n" } }),
    };
    const once = buildAuthoredTargetContents(onceInput);
    expect(once.incomplete).toEqual([]);
    expect(once.files.map((f) => f.path)).toEqual([ONCE]);
    expect(once.files[0].content).toContain(BARREL_IMPORT);
  });

  it("AC9 the triage test imports the classifier from the helper and defines none of its own", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, TRIAGE), "utf8");
    expect(src).toMatch(/import\s*\{\s*BARREL,\s*COLLECTOR,\s*classifySource\s*\}\s*from\s*'\.\.\/_helpers\/telemetry-mock-triage\.mjs';/);
    expect([
      /function\s+classifySource\s*\(/.test(src),
      /function\s+stripNonCodePositions\s*\(/.test(src),
      /const\s+SPECIFIER_LITERAL\b/.test(src),
    ]).toEqual([false, false, false]);
  });

  it("AC10 project.json lists the triage guard and the full-suite gate config is unchanged", () => {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".rks", "project.json"), "utf8"));
    const keys = Object.keys(raw);
    const stripped = JSON.parse(JSON.stringify(raw));
    delete stripped.fullSuiteGate.authoringGuards;
    // resolveFullSuiteGateConfig reports a testPaths entry that is not a file under the root as misconfigured,
    // so the comparison root gets a placeholder for every entry (makeRoot already writes the triage test).
    const placeholders = Object.fromEntries(raw.fullSuiteGate.testPaths.filter((p) => p !== TRIAGE).map((p) => [p, ""]));
    const before = makeRoot({ config: stripped, files: placeholders });
    expect(raw.fullSuiteGate.authoringGuards).toEqual([{ id: GUARD_ID, module: GUARD_MODULE }]);
    expect(keys[keys.length - 1]).toBe("fullSuiteGate");
    expect(resolveAuthoringGuards(REPO_ROOT)).toEqual({ guards: [{ id: GUARD_ID, module: GUARD_MODULE }] });
    expect(rooted(resolveFullSuiteGateConfig(REPO_ROOT), REPO_ROOT)).toEqual(rooted(resolveFullSuiteGateConfig(before), before));
  });

  it("AC11 checkAuthoredFiles ignores paths the triage walker does not scan", () => {
    const content = VITEST_IMPORT + "\n" + BARREL_IMPORT + "\n";
    const readRepoFile = () => triageSource([]);
    const ignored = checkAuthoredFiles({
      files: [
        { path: "packages/mcp-rks/src/foo.mjs", content },
        { path: "tests/unit/.hidden/x.test.mjs", content },
        { path: "tests/unit/helper-module.mjs", content },
        { path: "tests/node_modules/pkg/x.test.mjs", content },
      ],
      readRepoFile,
    });
    const scanned = checkAuthoredFiles({ files: [{ path: "tests/unit/scanned.test.mjs", content }], readRepoFile });
    expect(ignored).toEqual([]);
    expect(scanned.map((f) => f.file)).toEqual(["tests/unit/scanned.test.mjs"]);
  });

  it("AC12 the rks_test_block_check and rks_arch_verdict descriptions name the authoring guard checks and the golden matches the source", () => {
    const CHECKS = ["authoring_guard,", "authoring_guard_error", "authoring_guard_misconfigured", "authoring_guard_incomplete"];
    const golden = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tests/integration/fixtures/mcp-surface.golden.json"), "utf8"));
    const desc = (name) => (golden.tools.find((t) => t.name === name) || {}).description || "";
    const server = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server.mjs"), "utf8");
    const at = server.indexOf('name: "rks_test_block_check",');
    const entrySrc = server.slice(at, server.indexOf("inputSchema:", at));
    const names = (s) => s.includes("fullSuiteGate.authoringGuards") && CHECKS.every((c) => s.includes(c));
    const after = (s) => s.indexOf("authoring_guard") > s.indexOf("required_test_not_authored") && s.indexOf("required_test_not_authored") > -1;
    const texts = [entrySrc, desc("rks_test_block_check"), TOOL_DESCRIPTION, desc("rks_arch_verdict")];
    expect(at).toBeGreaterThan(-1);
    expect(texts.map(names)).toEqual([true, true, true, true]);
    expect(texts.map(after)).toEqual([true, true, true, true]);
    expect(TOOL_DESCRIPTION).toContain("Plan-ready authoring-guard gate:");
    expect(desc("rks_arch_verdict")).toBe(TOOL_DESCRIPTION);
    expect(TOOL_DESCRIPTION).not.toContain("only plan_ready check");
  });
});
