/**
 * backlog.feat.offrail-command-rail: rks_guardrails_off derives, refuses and records the command scope.
 * Real temp git repositories; guardrailsOff runs in-process with HOME, USERPROFILE and XDG_CONFIG_HOME
 * pointed at a temp directory (isolateEnv). Loop bodies collect; assertions run once after each loop.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deriveCommandScope, declaredCommandProblem, commandScopeDigest, testFileShapeProblem, TEST_ROOTS } from "../../packages/mcp-rks/src/shared/offrail-command-scope.mjs";
import {
  TEST_TIMEOUT, STORY_ID, IN_SCOPE, SCOPE_FILE, AC1_TEST_FILES, OK_SCRIPT, NOTHING_OPENED,
  isolateEnv, cleanupFixtures, makeProject, makePlainRoot, openSession, readJson, logEntries, openedState, commandsSection,
} from "./offrail-command-rail.fixtures.mjs";

let restoreEnv = null;
beforeEach(() => {
  restoreEnv = isolateEnv();
});
afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
  cleanupFixtures();
});

const SYNC_HOOKS_FILE = { "scripts/sync-hooks.mjs": "export {};\n" };
const SYNC_HOOKS_SCRIPT = { "sync-hooks": "node scripts/sync-hooks.mjs" };
const okCmd = (argv) => ({ id: "ok-cmd", argv });
const PRE_EXISTING_KEYS = ["sessionId", "problemId", "tier", "allowedFiles", "denyList", "writeMode", "startedAt", "reason", "preExistingDirty"];

describe("rks_guardrails_off command scope", () => {
  it("freezes the declared testFiles list as one vitest entry with no argv and no tier", async () => {
    const dir = makeProject();
    expect(await openSession(dir)).toMatchObject({ ok: true });
    const commands = readJson(dir, SCOPE_FILE).commands;
    expect(commands.filter((c) => c.id === "vitest")).toEqual([{ id: "vitest", source: "testFiles", testFiles: [...AC1_TEST_FILES] }]);
    expect(AC1_TEST_FILES.filter((p) => fs.existsSync(path.join(dir, p)))).toEqual([]);
  }, TEST_TIMEOUT);

  it("records commandScopeDigest on the session and keeps every pre-existing scope field", async () => {
    const dir = makeProject();
    expect(await openSession(dir)).toMatchObject({ ok: true });
    const scope = readJson(dir, SCOPE_FILE);
    const digest = crypto.createHash("sha256").update(JSON.stringify(scope.commands)).digest("hex");
    const entries = logEntries(dir).filter((e) => e.sessionId === scope.sessionId);
    expect(entries.map((e) => e.commandScopeDigest).filter((d) => d !== undefined)).toEqual([digest]);
    expect(commandScopeDigest(scope.commands)).toBe(digest);
    expect(Object.hasOwn(scope, "commandScopeDigest")).toBe(false);
    expect(Object.keys(scope).sort()).toEqual([...PRE_EXISTING_KEYS, "commands", "commandsUnavailable"].sort());
    expect({
      problemId: scope.problemId, tier: scope.tier, allowedFiles: scope.allowedFiles, denyList: scope.denyList,
      writeMode: scope.writeMode, reason: scope.reason, preExistingDirty: scope.preExistingDirty, startedAt: scope.startedAt,
    }).toEqual({
      problemId: STORY_ID, tier: "build-only", allowedFiles: [IN_SCOPE], denyList: null,
      writeMode: "scoped", reason: "t", preExistingDirty: [], startedAt: entries[0].startedAt,
    });
  }, TEST_TIMEOUT);

  it("writes the sync-hooks entry only when the script and the exact package.json script exist", async () => {
    const CASES = [
      { name: "script and exact package script", files: SYNC_HOOKS_FILE, packageScripts: SYNC_HOOKS_SCRIPT },
      { name: "script file missing", files: {}, packageScripts: SYNC_HOOKS_SCRIPT },
      { name: "package script differs", files: SYNC_HOOKS_FILE, packageScripts: { "sync-hooks": "node scripts/sync-hooks.mjs --verbose" } },
    ];
    const observed = [];
    for (const c of CASES) {
      const dir = makeProject({ files: c.files, packageScripts: c.packageScripts });
      const res = await openSession(dir);
      observed.push({ name: c.name, ok: res.ok, syncHooks: res.ok ? readJson(dir, SCOPE_FILE).commands.filter((x) => x.id === "sync-hooks") : res.reason });
    }
    expect(observed).toEqual([
      { name: CASES[0].name, ok: true, syncHooks: [{ id: "sync-hooks", source: "sync-hooks", argv: ["node", "scripts/sync-hooks.mjs"] }] },
      { name: CASES[1].name, ok: true, syncHooks: [] },
      { name: CASES[2].name, ok: true, syncHooks: [] },
    ]);
  }, TEST_TIMEOUT);

  it("writes no vitest entry and names vitest in commandsUnavailable without node_modules/vitest/vitest.mjs", async () => {
    const dir = makeProject({ vitest: false });
    expect(await openSession(dir)).toMatchObject({ ok: true });
    const scope = readJson(dir, SCOPE_FILE);
    expect(scope.commands.filter((c) => c.id === "vitest")).toEqual([]);
    expect(scope.commandsUnavailable.map((u) => [u.id, typeof u.reason === "string" && u.reason.length > 0])).toEqual([["vitest", true]]);
  }, TEST_TIMEOUT);

  it("adds declared Off-rail Commands entries with source story in order after the derived entries", async () => {
    const declared = [{ id: "two-step", argv: ["node", "scripts/two.mjs", "--flag"] }, { id: "one-step", argv: ["node", OK_SCRIPT] }];
    const dir = makeProject({ files: { ...SYNC_HOOKS_FILE, "scripts/two.mjs": "export {};\n" }, packageScripts: SYNC_HOOKS_SCRIPT, extraBody: commandsSection(declared) });
    expect(await openSession(dir)).toMatchObject({ ok: true });
    expect(readJson(dir, SCOPE_FILE).commands).toEqual([
      { id: "vitest", source: "testFiles", testFiles: [...AC1_TEST_FILES] },
      { id: "sync-hooks", source: "sync-hooks", argv: ["node", "scripts/sync-hooks.mjs"] },
      { id: "two-step", source: "story", argv: ["node", "scripts/two.mjs", "--flag"] },
      { id: "one-step", source: "story", argv: ["node", OK_SCRIPT] },
    ]);
  }, TEST_TIMEOUT);

  it("refuses invalid_command_scope for each malformed case with nothing opened and admits a not-yet-existing test file", async () => {
    const valid = okCmd(["node", OK_SCRIPT]);
    const CASES = [
      { name: "malformed json", project: { extraBody: commandsSection(null, "[ { not json") }, cause: /malformed json/ },
      { name: "two sections", project: { extraBody: [...commandsSection([valid]), ...commandsSection([valid])] }, cause: /more than one section/ },
      { name: "after ARCH Guidance", project: { extraBody: ["## ARCH Guidance", "", "Fixture guidance.", "", ...commandsSection([valid])] }, cause: /after the last ## ARCH Guidance/ },
      { name: "duplicate id", project: { extraBody: commandsSection([valid, valid]) }, cause: /duplicate or derived id/ },
      { name: "derived id", project: { files: SYNC_HOOKS_FILE, packageScripts: SYNC_HOOKS_SCRIPT, extraBody: commandsSection([{ id: "sync-hooks", argv: ["node", OK_SCRIPT] }]) }, cause: /duplicate or derived id/ },
      { name: "id pattern", project: { extraBody: commandsSection([{ id: "Bad_Id", argv: ["node", OK_SCRIPT] }]) }, cause: /id must match/ },
      { name: "argv[0] not node", project: { extraBody: commandsSection([okCmd(["sh", OK_SCRIPT])]) }, cause: /argv\[0\] must be 'node'/ },
      { name: "argv[1] absolute", project: { extraBody: commandsSection([okCmd(["node", "/usr/lib/x.mjs"])]) }, cause: /argv\[1\]: absolute path/ },
      { name: "argv[1] dot-dot", project: { extraBody: commandsSection([okCmd(["node", "../x.mjs"])]) }, cause: /argv\[1\]: holds a '\.\.' segment/ },
      { name: "argv[1] wildcard", project: { extraBody: commandsSection([okCmd(["node", "scripts/*.mjs"])]) }, cause: /argv\[1\]: holds a wildcard/ },
      { name: "argv[1] -e", project: { extraBody: commandsSection([okCmd(["node", "-e", "1"])]) }, cause: /argv\[1\]: starts with '-'/ },
      { name: "argv[1] --require", project: { extraBody: commandsSection([okCmd(["node", "--require", OK_SCRIPT])]) }, cause: /argv\[1\]: starts with '-'/ },
      { name: "argv[1] missing file", project: { extraBody: commandsSection([okCmd(["node", "scripts/missing.mjs"])]) }, cause: /argv\[1\]: does not exist/ },
      { name: "NUL argument", project: { extraBody: commandsSection([okCmd(["node", OK_SCRIPT, "a\u0000b"])]) }, cause: /holds NUL/ },
      { name: "over 64 arguments", project: { extraBody: commandsSection([okCmd(["node", OK_SCRIPT, ...Array.from({ length: 65 }, (_, i) => `a${i}`)])]) }, cause: /more than 64 arguments/ },
      { name: "testFiles wildcard", project: { testFiles: ["tests/*.test.mjs"] }, cause: /testFiles: holds a wildcard/ },
      // No vitest.config.mock.mjs: with it, the pre-existing unobservable check refuses this path first.
      { name: "testFiles leading dash", project: { testFiles: ["-x.test.mjs"], mockConfig: false }, cause: /testFiles: starts with '-'/ },
    ];
    const observed = [];
    for (const c of CASES) {
      const dir = makeProject(c.project);
      const res = await openSession(dir);
      const causes = (res.entries ?? []).map((e) => String(e.reason)).join("; ");
      observed.push({ name: c.name, reason: res.reason, caused: c.cause.test(causes), opened: openedState(dir) });
    }
    expect(observed).toHaveLength(CASES.length);
    expect(observed).toEqual(CASES.map((c) => ({ name: c.name, reason: "invalid_command_scope", caused: true, opened: { ...NOTHING_OPENED } })));
    // Shape-only validation: AC1's test files do not exist yet and the session still opens.
    const admitted = makeProject();
    expect(AC1_TEST_FILES.filter((p) => fs.existsSync(path.join(admitted, p)))).toEqual([]);
    expect(await openSession(admitted)).toMatchObject({ ok: true });
    // An absolute or '..' testFiles path is refused earlier by the pre-existing test_file_unobservable check
    // (backlog.fix.unobservable-test-file-refused-before-build), which keeps its precedence; the command-scope
    // derivation flags the same paths, checked here without opening a session.
    const EARLIER = ["/abs/a.test.mjs", "tests/../x.test.mjs"];
    const plain = makePlainRoot();
    const flagged = EARLIER.map((p) => deriveCommandScope(plain, STORY_ID, { loadTestFiles: () => [p] }).invalid.map((e) => e.reason));
    expect(flagged).toEqual([["testFiles: absolute path"], ["testFiles: holds a '..' segment"]]);
    const earlier = [];
    for (const p of EARLIER) {
      const dir = makeProject({ testFiles: [p] });
      const res = await openSession(dir);
      earlier.push({ reason: res.reason, opened: openedState(dir) });
    }
    expect(earlier).toEqual(EARLIER.map(() => ({ reason: "test_file_unobservable", opened: { ...NOTHING_OPENED } })));
  }, TEST_TIMEOUT);

  it("refuses invalid_command_scope for a testFiles path outside tests/", async () => {
    // No vitest.config.mock.mjs: with it, the pre-existing unobservable check refuses src/ first
    // (outside_every_tier); without it that check gives no judgement and this refusal is reached.
    const dir = makeProject({ testFiles: ["src/a.test.mjs"], mockConfig: false });
    const res = await openSession(dir);
    expect(res).toMatchObject({ ok: false, reason: "invalid_command_scope" });
    expect(res.entries.map((e) => [e.entry, /not under a test root/.test(e.reason)])).toEqual([["src/a.test.mjs", true]]);
    expect(openedState(dir)).toEqual({ ...NOTHING_OPENED });
    // AC4: with vitest.config.mock.mjs present the pre-existing unobservable check reaches src/ first
    // (outside_every_tier) and keeps its precedence, with the same nothing-opened state.
    const withMock = makeProject({ testFiles: ["src/a.test.mjs"] });
    const first = await openSession(withMock);
    expect({ reason: first.reason, opened: openedState(withMock) }).toEqual({ reason: "test_file_unobservable", opened: { ...NOTHING_OPENED } });
    expect(testFileShapeProblem("tests/unit/a.test.mjs")).toBeNull();
    expect(TEST_ROOTS).toEqual(["tests/"]);
  }, TEST_TIMEOUT);

  it("declaredCommandProblem is exported and is the validator deriveCommandScope uses", () => {
    const root = makePlainRoot();
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: SYNC_HOOKS_SCRIPT }));
    fs.writeFileSync(path.join(root, "scripts/sync-hooks.mjs"), "export {};\n");
    const reserved = new Set(["sync-hooks"]);
    const BAD = [
      { id: "sync-hooks", argv: ["node", OK_SCRIPT] },
      { id: "Bad_Id", argv: ["node", OK_SCRIPT] },
      { id: "x1", argv: ["sh", OK_SCRIPT] },
      { id: "x2", argv: ["node", "/usr/lib/x.mjs"] },
      { id: "x3", argv: ["node", "../x.mjs"] },
      { id: "x4", argv: ["node", "scripts/*.mjs"] },
      { id: "x5", argv: ["node", "-e", "1"] },
      { id: "x6", argv: ["node", "--require", OK_SCRIPT] },
      { id: "x7", argv: ["node", "scripts/missing.mjs"] },
      { id: "x8", argv: ["node", OK_SCRIPT, "a\u0000b"] },
      { id: "x9", argv: ["node", OK_SCRIPT, ...Array.from({ length: 65 }, (_, i) => `a${i}`)] },
    ];
    expect(typeof declaredCommandProblem).toBe("function");
    expect(declaredCommandProblem(root, { id: "fine", argv: ["node", OK_SCRIPT, "--flag"] }, reserved)).toBeNull();
    const pairs = BAD.map((entry) => {
      const direct = declaredCommandProblem(root, entry, reserved);
      const storyBody = commandsSection([entry]).join("\n");
      const derived = deriveCommandScope(root, STORY_ID, { storyBody, loadTestFiles: () => [] }).invalid.map((e) => e.reason);
      return { id: entry.id, direct: typeof direct === "string" && direct.length > 0, same: derived.length === 1 && derived[0] === direct };
    });
    expect(pairs).toEqual(BAD.map((e) => ({ id: e.id, direct: true, same: true })));
  });
});
