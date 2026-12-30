// CREATE FILE: tests/unit/test-static-analysis-unrecognised-test-forms.test.mjs
/**
 * backlog.fix.test-static-analysis-unrecognised-test-forms-fail-closed — analyzeTestContent
 * recognises the common vitest test-declaration forms, and refuses with a blocking
 * unrecognised_test_form issue any it/test/xit/xtest/fit call it still cannot parse.
 *
 * Every form under test is a string fixture: test-static-analysis masks literal interiors,
 * so the fixtures are not analysed as part of this file. This file declares its own tests
 * only as it("literal", () => {...}). Fences and the create directive are built by
 * concatenation so this file can itself sit in a story's fenced create block.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  analyzeTestContent,
  analyzeTestQuality,
  buildStaticAnalysisReport,
} from "../../packages/mcp-rks/src/server/test-static-analysis.mjs";
import { runPlanReadyTool } from "../../packages/mcp-rks/src/server/plan-ready.mjs";

const FILE = "forms.test.mjs";
const UNRECOGNISED = "unrecognised_test_form";

/** The verdict the assertions compare: ok, the no_assertions lines, the unrecognised count. */
function verdict(src, opts) {
  const res = analyzeTestContent(src, FILE, opts);
  return {
    ok: res.ok,
    noAssertionLines: res.issues.filter((i) => i.type === "no_assertions").map((i) => i.line),
    unrecognised: res.issues.filter((i) => i.type === UNRECOGNISED).length,
  };
}

/** verdict() over a name -> source map, as a name -> verdict object. */
function verdicts(forms) {
  return Object.fromEntries(Object.entries(forms).map(([name, src]) => [name, verdict(src)]));
}

/** Every name in `forms` mapped to the same expected verdict. */
function every(forms, expected) {
  return Object.fromEntries(Object.keys(forms).map((name) => [name, expected]));
}

const BLOCKED_ON_LINE_1 = { ok: false, noAssertionLines: [1], unrecognised: 0 };
const PASSES = { ok: true, noAssertionLines: [], unrecognised: 0 };
const TWO = "{ expect(a).toBe(1); expect(b).toBe(2); }";

describe("header recognition — widened forms are analysed", () => {
  it("an assertion-free body after an options object or identifier yields one blocking no_assertions and no unrecognised_test_form", () => {
    const FORMS = {
      objectOptions: 'it("opts", { timeout: 1000 }, () => { doThing(); });\n',
      identifierOptions: 'it("slow", SLOW, () => { doThing(); });\n',
      testObjectOptions: 'test("retry", { retry: 2 }, async () => { doThing(); });\n',
    };
    const got = verdicts(FORMS);
    expect(Object.keys(got)).toHaveLength(3);
    expect(got).toEqual(every(FORMS, BLOCKED_ON_LINE_1));
  });

  it("skipIf, runIf, concurrent, sequential and fails modifiers on it and test are analysed: an assertion-free body yields one blocking no_assertions", () => {
    const FORMS = {
      itSkipIf: 'it.skipIf(process.env.CI)("a", () => { doThing(); });\n',
      itRunIf: 'it.runIf(isLinux)("b", () => { doThing(); });\n',
      testSkipIf: 'test.skipIf(cond)("c", () => { doThing(); });\n',
      testRunIf: 'test.runIf(cond)("c2", () => { doThing(); });\n',
      concurrent: 'it.concurrent("d", async () => { doThing(); });\n',
      sequential: 'it.sequential("e", () => { doThing(); });\n',
      fails: 'it.fails("f", () => { doThing(); });\n',
    };
    const got = verdicts(FORMS);
    expect(Object.keys(got)).toHaveLength(7);
    expect(got).toEqual(every(FORMS, BLOCKED_ON_LINE_1));
  });

  it("each() after a concurrent, skip or only modifier is analysed: an assertion-free body yields one blocking no_assertions", () => {
    const FORMS = {
      itConcurrentEach: 'it.concurrent.each([[1], [2]])("row %s", (n) => { doThing(n); });\n',
      testConcurrentEach: 'test.concurrent.each([[1]])("u %s", (n) => { doThing(n); });\n',
      itSkipEach: 'it.skip.each([[1]])("s %s", (n) => { doThing(n); });\n',
      testOnlyEach: 'test.only.each([[1]])("t %s", (n) => { doThing(n); });\n',
    };
    const got = verdicts(FORMS);
    expect(Object.keys(got)).toHaveLength(4);
    expect(got).toEqual(every(FORMS, BLOCKED_ON_LINE_1));
  });

  it("a non-literal first argument (identifier, member expression, interpolated template) is analysed: an assertion-free body yields one blocking no_assertions", () => {
    const FORMS = {
      identifierName: 'it(name, () => { doThing(); });\n',
      memberName: 'it(c.title, () => { doThing(); });\n',
      templateName: 'it(`case ${n}`, () => { doThing(n); });\n',
    };
    const got = verdicts(FORMS);
    expect(Object.keys(got)).toHaveLength(3);
    expect(got).toEqual(every(FORMS, BLOCKED_ON_LINE_1));
  });

  it("a bare-parameter arrow and a parameter list containing a closing paren are analysed: an assertion-free body yields one blocking no_assertions", () => {
    const FORMS = {
      bareParam: 'it("bare", done => { doThing(done); });\n',
      destructuredDefault: 'it("destructured", ({ a = f() }) => { doThing(a); });\n',
    };
    const got = verdicts(FORMS);
    expect(Object.keys(got)).toHaveLength(2);
    expect(got).toEqual(every(FORMS, BLOCKED_ON_LINE_1));
  });

  it("an expression-body arrow is bounded by its own call: an assertion-free expression yields no_assertions on its line only", () => {
    const got = verdict('it("e1", () => doThing());\nit("e2", () => expect(a).toBe(1));\n');
    expect(got.noAssertionLines).toEqual([1]);
    expect(got.unrecognised).toBe(0);
    expect(got.ok).toBe(false);
  });

  it("the xit, xtest and fit aliases are analysed: an assertion-free body yields one blocking no_assertions", () => {
    const FORMS = {
      xit: 'xit("x1", () => { doThing(); });\n',
      xtest: 'xtest("x2", () => { doThing(); });\n',
      fit: 'fit("x3", () => { doThing(); });\n',
    };
    const got = verdicts(FORMS);
    expect(Object.keys(got)).toHaveLength(3);
    expect(got).toEqual(every(FORMS, BLOCKED_ON_LINE_1));
  });

  it("every widened form whose body holds two assertions passes with ok true and no finding", () => {
    const FORMS = {
      objectOptions: 'it("o", { timeout: 1000 }, () => ' + TWO + ");\n",
      identifierOptions: 'it("o2", SLOW, () => ' + TWO + ");\n",
      itSkipIf: 'it.skipIf(cond)("p", () => ' + TWO + ");\n",
      testRunIf: 'test.runIf(cond)("q", () => ' + TWO + ");\n",
      concurrent: 'it.concurrent("r", async () => ' + TWO + ");\n",
      sequential: 'it.sequential("r2", () => ' + TWO + ");\n",
      fails: 'it.fails("r3", () => ' + TWO + ");\n",
      concurrentEach: 'it.concurrent.each([[1]])("s %s", (n) => ' + TWO + ");\n",
      identifierName: "it(name, () => " + TWO + ");\n",
      memberName: "it(c.title, () => " + TWO + ");\n",
      bareParam: 'it("t", done => ' + TWO + ");\n",
      destructuredDefault: 'it("u", ({ a = f() }) => ' + TWO + ");\n",
      xit: 'xit("v", () => ' + TWO + ");\n",
      xtest: 'xtest("w", () => ' + TWO + ");\n",
      fit: 'fit("y", () => ' + TWO + ");\n",
    };
    const got = verdicts(FORMS);
    expect(Object.keys(got)).toHaveLength(15);
    expect(got).toEqual(every(FORMS, PASSES));
  });

  it("an expression-body arrow whose expression is an assertion yields no no_assertions and ok true", () => {
    const got = verdict('it("e", () => expect(a).toBe(1));\nit("f", () => expect(b).toEqual([2]));\n');
    expect(got).toEqual(PASSES);
    expect(got.noAssertionLines).toHaveLength(0);
  });
});

describe("fail closed — unrecognised_test_form", () => {
  it("a test whose callback is a handler reference yields a blocking unrecognised_test_form carrying file, line, severity critical, reason, remedy, blocksRegardlessOfChange and the header text in snippet", () => {
    const src = 'import { it } from "vitest";\nit("reuses a handler", sharedHandler);\n';
    const res = analyzeTestContent(src, "uf.test.mjs");
    const found = res.issues.filter((i) => i.type === UNRECOGNISED);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      file: "uf.test.mjs",
      line: 2,
      severity: "critical",
      reason: "callback_not_inline",
      blocksRegardlessOfChange: true,
    });
    expect(found[0].snippet).toContain('it("reuses a handler", sharedHandler)');
    expect(found[0].remedy).toContain('it("reuses a handler", () => { ... })');
    expect(found[0].message).toContain("uf.test.mjs:2");
    expect(found[0].message).toContain("NOT checked");
    expect(found[0].message).toContain("sharedHandler");
    expect(res.ok).toBe(false);
  });

  it("an unknown modifier and a one-argument call each carry their reason and a remedy naming the recognised form", () => {
    const unknown = analyzeTestContent('test.for([[1]])("row %s", ([n]) => { doThing(n); });\n', FILE);
    const [forIssue, ...moreFor] = unknown.issues.filter((i) => i.type === UNRECOGNISED);
    expect(moreFor).toEqual([]);
    expect(forIssue).toMatchObject({ line: 1, reason: "unknown_modifier", blocksRegardlessOfChange: true });
    expect(forIssue.message).toContain("`.for`");
    expect(forIssue.message).toContain(".skipIf(cond)");
    expect(forIssue.message).toContain(".runIf(cond)");
    expect(unknown.ok).toBe(false);

    const oneArg = analyzeTestContent('it("x");\n', FILE);
    const [argIssue, ...moreArg] = oneArg.issues.filter((i) => i.type === UNRECOGNISED);
    expect(moreArg).toEqual([]);
    expect(argIssue).toMatchObject({ line: 1, reason: "unparsed_arguments", blocksRegardlessOfChange: true });
    expect(argIssue.remedy).toContain('it.todo("x")');
    expect(oneArg.ok).toBe(false);
  });

  it("no assertion-free test declaration is silently passed: every fixture form yields ok false", () => {
    const FORMS = {
      handlerRef: 'it("h", sharedHandler);\n',
      skipIfHandlerRef: 'it.skipIf(cond)("h2", sharedHandler);\n',
      factoryCallback: 'it("h3", makeCallback());\n',
      testFor: 'test.for([[1]])("row %s", ([n]) => { doThing(n); });\n',
      xtestHandlerRef: 'xtest("h4", sharedHandler);\n',
    };
    const silent = Object.entries(FORMS).filter(([, src]) => verdict(src).ok).map(([name]) => name);
    expect(Object.keys(FORMS)).toHaveLength(5);
    expect(silent).toEqual([]);
  });

  it("unrecognised_test_form blocks whatever changedByThisRun says: null with no changed-line set, true when any line of the call changed, false when none did, ok false in every case", () => {
    const src = [
      'import { it } from "vitest";',
      "it(",
      '  "reuses a handler",',
      "  sharedHandler,",
      ");",
      "",
    ].join("\n");
    const flagOf = (opts) => {
      const res = analyzeTestContent(src, FILE, opts);
      const [issue] = res.issues.filter((i) => i.type === UNRECOGNISED);
      return {
        ok: res.ok,
        line: issue?.line,
        changedByThisRun: issue?.changedByThisRun,
        always: issue?.blocksRegardlessOfChange,
      };
    };
    expect(flagOf(undefined)).toEqual({ ok: false, line: 2, changedByThisRun: null, always: true });
    expect(flagOf({ changedLines: new Set([2]) })).toEqual({ ok: false, line: 2, changedByThisRun: true, always: true });
    expect(flagOf({ changedLines: new Set([4]) })).toEqual({ ok: false, line: 2, changedByThisRun: true, always: true });
    // Revised AC5: measured false (no line of the call changed), and it STILL blocks.
    expect(flagOf({ changedLines: new Set([1]) })).toEqual({ ok: false, line: 2, changedByThisRun: false, always: true });
  });

  it("non-test identifiers, imports, regex .test calls, strings and comments yield no unrecognised_test_form", () => {
    const src = [
      'import { it, test, expect } from "vitest";',
      'obj.it("x", handler);',
      'submit("x", handler);',
      'emit("x", handler);',
      'protest("x", handler);',
      'fitness("x", handler);',
      "const matched = /a/.test(s);",
      "const quoted = 'it(1, handler)';",
      '// it("y", handler)',
      'it("real", () => { expect(a).toBe(1); });',
      "",
    ].join("\n");
    const res = analyzeTestContent(src, FILE);
    expect(res.issues.filter((i) => i.type === UNRECOGNISED)).toEqual([]);
    expect(res.ok).toBe(true);
    // Positive control: the real test on line 10 was extracted (single_assertion names it).
    expect(res.warnings.filter((w) => w.type === "single_assertion").map((w) => w.testName)).toEqual(["real"]);
  });
});

describe("reason coverage and callback naming", () => {
  it("a call modifier continued with a dot instead of its own argument list yields modifier_without_argument, blocking, and ok false", () => {
    const res = analyzeTestContent('it.skipIf.only("x", () => { expect(1).toBe(1); });\n', FILE);
    const found = res.issues.filter((i) => i.type === UNRECOGNISED);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ line: 1, reason: "modifier_without_argument", severity: "critical", blocksRegardlessOfChange: true });
    expect(res.ok).toBe(false);
  });

  it("an unclosed test call yields unterminated_call, blocking, and ok false", () => {
    const res = analyzeTestContent('it("x", () => { expect(1).toBe(1);\n', FILE);
    const found = res.issues.filter((i) => i.type === UNRECOGNISED);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ line: 1, reason: "unterminated_call", severity: "critical", blocksRegardlessOfChange: true });
    expect(res.ok).toBe(false);
  });

  it("an unclosed modifier argument list yields unterminated_call and ok false", () => {
    const res = analyzeTestContent("it.skipIf(cond\n", FILE);
    const found = res.issues.filter((i) => i.type === UNRECOGNISED);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ line: 1, reason: "unterminated_call", blocksRegardlessOfChange: true });
    expect(res.ok).toBe(false);
  });

  it("a bare member reference yields no unrecognised_test_form while the same chain called is refused", () => {
    const bare = analyzeTestContent("it.foo;\nit.skipIf;\n", FILE);
    expect(bare.issues.filter((i) => i.type === UNRECOGNISED)).toEqual([]);
    const called = analyzeTestContent('it.foo("y", () => { expect(a).toBe(1); });\n', FILE);
    expect(called.issues.filter((i) => i.type === UNRECOGNISED).map((i) => i.reason)).toEqual(["unknown_modifier"]);
    expect(called.ok).toBe(false);
  });

  it("the problem-chain refusal comment in scanTestCalls names the bare member reference gap and the aliasing limit", () => {
    const src = fs.readFileSync(new URL("../../packages/mcp-rks/src/server/test-static-analysis.mjs", import.meta.url), "utf8");
    expect(src).toContain("function scanTestCalls(masked)");
    expect(src).toContain("bare member reference");
    expect(src).toContain("Aliasing");
    expect(src).toContain("if (problem.reason === 'unterminated_call' || next === '(' || next === '.') {");
  });

  it("a three-argument call with an identifier options constant before a handler reference names the handler, not the options constant, as the callback", () => {
    const res = analyzeTestContent('it("x", SLOW_OPTS, handler);\n', FILE);
    const found = res.issues.filter((i) => i.type === UNRECOGNISED);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ reason: "callback_not_inline", severity: "critical", blocksRegardlessOfChange: true });
    expect(found[0].message).toContain("its callback `handler`");
    expect(found[0].message).not.toContain("callback `SLOW_OPTS`");
    expect(found[0].remedy).toContain("body of `handler`");
    expect(found[0].remedy).not.toContain("SLOW_OPTS");
    expect(res.ok).toBe(false);
  });

  it("a handler before a numeric timeout and a handler after an options object are both named as the callback", () => {
    const named = (src) => analyzeTestContent(src, FILE).issues
      .filter((i) => i.type === UNRECOGNISED)
      .map((i) => [i.reason, i.message.includes("its callback `handler`")]);
    expect(named('it("x", handler, 5000);\n')).toEqual([["callback_not_inline", true]]);
    expect(named('it("x", { timeout: 1 }, handler);\n')).toEqual([["callback_not_inline", true]]);
  });
});

describe("todo and describe modifiers", () => {
  it("it.todo and test.todo with no callback yield no issue and ok true", () => {
    const res = analyzeTestContent('it.todo("later");\ntest.todo("later too");\n', FILE);
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it("a todo carrying an assertion-free callback is analysed or refused, never passed: ok false with no_assertions or unrecognised_test_form", () => {
    const res = analyzeTestContent('it.todo("n", () => { doThing(); });\n', FILE);
    const types = res.issues.map((i) => i.type);
    expect(res.ok).toBe(false);
    expect(types.some((t) => t === "no_assertions" || t === UNRECOGNISED)).toBe(true);
  });

  it("it calls inside describe.skipIf, describe.each, describe.concurrent and describe.only are still analysed", () => {
    const src = [
      'describe.skipIf(cond)("d1", () => {',
      '  it("in skipIf", () => { doThing(); });',
      "});",
      'describe.each([[1]])("d2 %s", (n) => {',
      '  it("in each", () => { doThing(n); });',
      "});",
      'describe.concurrent("d3", () => {',
      '  it("in concurrent", () => { doThing(); });',
      "});",
      'describe.only("d4", () => {',
      '  it("in only", () => { doThing(); });',
      "});",
      "",
    ].join("\n");
    const got = verdict(src);
    expect(got.noAssertionLines).toEqual([2, 5, 8, 11]);
    expect(got.unrecognised).toBe(0);
    expect(got.ok).toBe(false);
  });
});

const STORY = "backlog.test-story";
const TEST_PATH = "tests/unit/x.test.mjs";
const FENCE = "`" + "`" + "`";
const DIRECTIVE = "// CREATE" + " FILE: ";
const roots = [];

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function storyNote(blockLines) {
  return [
    "---",
    'id: "' + STORY + '"',
    'title: "Test Story"',
    'phase: "ready"',
    "targetFiles:",
    '  - path: "' + TEST_PATH + '"',
    '    op: "create"',
    "testRequirements:",
    '  - "Test something"',
    "---",
    "",
    "## Problem",
    "",
    "Something.",
    "",
    "### Create directive",
    "",
    DIRECTIVE + TEST_PATH,
    FENCE + "js",
    ...blockLines,
    FENCE,
    "",
  ].join("\n");
}

async function planReadyFinding(blockLines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-unrecognised-forms-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, "notes", STORY + ".md"), storyNote(blockLines));
  const res = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: root });
  const issue = (res.issues || []).find((i) => i.check === "create_test_block_static_analysis");
  return { ready: res.ready, issue };
}

describe("rks_plan_ready on an authored create test block", () => {
  it("a block whose only test passes a handler reference is not ready and reports an unrecognised_test_form finding", async () => {
    const { ready, issue } = await planReadyFinding([
      'import { it } from "vitest";',
      'it("reuses a handler", sharedHandler);',
    ]);
    expect(ready).toBe(false);
    expect(issue?.file).toBe(TEST_PATH);
    expect((issue?.findings || []).map((f) => f.type)).toContain(UNRECOGNISED);
  });

  it("a block whose only test is an assertion-free it(name, SLOW, fn) is not ready and reports a no_assertions finding", async () => {
    const { ready, issue } = await planReadyFinding([
      'import { it } from "vitest";',
      "const SLOW = 30000;",
      'it("slow and empty", SLOW, () => {',
      "  doThing();",
      "});",
    ]);
    expect(ready).toBe(false);
    expect(issue?.file).toBe(TEST_PATH);
    expect((issue?.findings || []).map((f) => f.type)).toContain("no_assertions");
  });
});

describe("exec Layer D entry point — analyzeTestQuality", () => {
  it("an unrecognised call outside the changed lines still blocks and is not reported as non-blocking, while a float finding outside them stays non-blocking", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-unrecognised-layer-d-"));
    roots.push(root);
    const file = "layer-d.test.mjs";
    fs.writeFileSync(path.join(root, file), [
      'import { it, expect } from "vitest";',
      'it("old", () => {',
      "  expect(ratio).toBe(10.22);",
      "  expect(ratio).toBeTruthy();",
      "});",
      'it("reuses a handler", sharedHandler);',
      'it("new", () => {',
      "  expect(add(1, 2)).toBe(3);",
      "  expect(add(2, 2)).toBe(4);",
      "});",
      "",
    ].join("\n"));
    const res = analyzeTestQuality(root, [file], { [file]: [7, 8, 9, 10] });
    const [unrecognised] = res.issues.filter((i) => i.type === UNRECOGNISED);
    expect(unrecognised).toMatchObject({ line: 6, changedByThisRun: false, blocksRegardlessOfChange: true });
    expect(res.ok).toBe(false);
    expect(res.summary.blockingIssues).toBe(1);
    const warned = [];
    const report = buildStaticAnalysisReport(res, [], { warn: (m) => warned.push(m) });
    expect(report.nonBlockingIssues.map((i) => `${i.type}:${i.line}`)).toEqual(["float_exact_equality:3"]);
    expect(warned.some((m) => m.includes(UNRECOGNISED))).toBe(false);
  });
});
