/**
 * backlog.fix.static-gate-rejection-refine-recovery
 *
 * A static-analysis gate rejection in rks_exec must reach the next plan:
 * exec derives fix_test_assertion suggestions from critical issues, refine's
 * test_failed branch recognizes serialized static-analysis issues, refine-apply
 * records the analyzer message for the planner, and the Build prompt routes
 * status static_analysis_failed into step 6a.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';

const mockEmit = vi.fn();
vi.mock('@routekit/telemetry', () => ({
  getTelemetryCollector: () => ({ emit: mockEmit, flush: vi.fn() }),
  ensureTelemetryStorage: () => ({ emit: vi.fn(), flush: vi.fn() }),
  resetTelemetryCollector: vi.fn(),
}));

const { deriveStaticAnalysisRefinementSuggestions } = await import('../../packages/mcp-rks/src/server/exec.mjs');
const { runRefineTool, runRefineApplyTool } = await import('../../packages/mcp-rks/src/server/refine.mjs');
const { readPlannerNote } = await import('../../packages/mcp-rks/src/shared/planner-note.mjs');
const { ARCH_SUBJECT_VERSION, noteSubjectDigest } = await import('../../packages/mcp-rks/src/workflow/arch-verdict.mjs');
const { parseFrontmatter } = await import('../../packages/mcp-rks/src/shared/frontmatter.mjs');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXEC_SRC = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/exec.mjs'), 'utf8');
const BUILD_PROMPT = fs.readFileSync(path.join(REPO_ROOT, '.rks/prompts/governor-build.md'), 'utf8');

const TEST_FILE = 'tests/unit/sample.test.mjs';
// extractTestStackFrame matches only js/jsx/ts/tsx after .test., so the Path 2 frame uses a .test.js path.
const FRAME_FILE = 'tests/unit/sample.test.js';
const MESSAGE = 'Test "loops" only asserts inside the braced body of an iteration construct';
const CRITICAL = { file: TEST_FILE, line: 214, type: 'iteration_only_assertion', severity: 'critical', changedByThisRun: true, message: MESSAGE };
const WARNING = { file: TEST_FILE, line: 9, type: 'float_exact_equality', severity: 'warning', changedByThisRun: true, message: 'float compared exactly' };
const NON_BLOCKING_MESSAGE = 'Test "pre-existing" only asserts inside the braced body of an iteration construct';
const NON_BLOCKING = { file: TEST_FILE, line: 12, type: 'iteration_only_assertion', severity: 'critical', changedByThisRun: false, message: NON_BLOCKING_MESSAGE };

describe('exec static_analysis_failed refinementSuggestions', () => {
  it('maps each critical issue to a fix_test_assertion carrying type and message', () => {
    const out = deriveStaticAnalysisRefinementSuggestions([CRITICAL]);
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('fix_test_assertion');
    expect(out[0].file).toBe(TEST_FILE);
    expect(out[0].line).toBe(214);
    expect(out[0].reason).toContain('iteration_only_assertion');
    expect(out[0].reason).toContain(MESSAGE);
  });

  it('emits no suggestion for a warning-severity issue', () => {
    expect(deriveStaticAnalysisRefinementSuggestions([WARNING])).toEqual([]);
  });

  it('emits no suggestion for a critical issue with changedByThisRun false', () => {
    expect(deriveStaticAnalysisRefinementSuggestions([NON_BLOCKING])).toEqual([]);
    const mixed = deriveStaticAnalysisRefinementSuggestions([NON_BLOCKING, CRITICAL]);
    expect(mixed).toHaveLength(1);
    expect(mixed[0].line).toBe(214);
    expect(mixed[0].reason).toContain(MESSAGE);
  });

  it('the static_analysis_failed return carries refinementSuggestions beside staticAnalysis, issues and hint', () => {
    const idx = EXEC_SRC.indexOf("status: 'static_analysis_failed'");
    expect(idx).toBeGreaterThan(-1);
    const obj = EXEC_SRC.slice(EXEC_SRC.lastIndexOf('return {', idx), EXEC_SRC.indexOf('};', idx));
    expect(obj).toMatch(/refinementSuggestions/);
    expect(obj).toMatch(/\n\s+staticAnalysis,\n/);
    expect(obj).toContain('issues: staticResult.issues');
    expect(obj).toContain("hint: 'Fix the test quality issues and re-run rks_exec'");
  });
});

describe('refine test_failed static-analysis recognizer', () => {
  let root;
  const ID = 'backlog.fix.static-gate-fixture';

  beforeEach(() => {
    mockEmit.mockClear();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-static-gate-'));
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.1' }));
    const note = [
      '---',
      `id: "${ID}"`,
      'title: "Fixture"',
      'desc: "fixture"',
      'phase: "ready"',
      'targetFiles:',
      '  - path: "src/foo.mjs"',
      '    op: "edit"',
      `  - path: "${TEST_FILE}"`,
      '    op: "edit"',
      `  - path: "${FRAME_FILE}"`,
      '    op: "edit"',
      '---',
      '',
      '## Problem',
      'fixture',
      '',
      '## Solution',
      'fixture',
      '',
      '## Acceptance Criteria',
      '- [ ] ac1',
    ].join('\n');
    fs.writeFileSync(path.join(root, 'notes', `${ID}.md`), note);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const refine = (context) => runRefineTool({ projectRoot: root, problemId: ID, trigger: 'test_failed', context, projectId: 'fixture-project' });
  const issuesContext = `status: static_analysis_failed\nissues: ${JSON.stringify([CRITICAL])}`;

  it('returns a fix_test_assertion whose reason carries the analyzer message', async () => {
    const res = await refine(issuesContext);
    const fixes = (res.suggestions || []).filter((s) => s.type === 'fix_test_assertion');
    expect(fixes.length).toBeGreaterThan(0);
    expect(fixes.some((s) => String(s.reason).includes(MESSAGE))).toBe(true);
  });

  it('is not replaced or accompanied by the Path 2 stack-frame suggestion', async () => {
    const frameLine = `    at ${FRAME_FILE}:214:5`;
    // Positive control: the frame line alone reaches Path 2.
    const control = await refine(frameLine);
    const controlFixes = (control.suggestions || []).filter((s) => s.type === 'fix_test_assertion');
    expect(controlFixes).toHaveLength(1);
    expect(String(controlFixes[0].reason).startsWith('Test failure at')).toBe(true);
    const res = await refine(`${issuesContext}\n${frameLine}`);
    const fixes = (res.suggestions || []).filter((s) => s.type === 'fix_test_assertion');
    const withoutMessage = fixes.filter((s) => !String(s.reason).includes(MESSAGE));
    expect(fixes.length).toBeGreaterThan(0);
    expect(withoutMessage).toEqual([]);
  });

  it('a context with no recognizable signal keeps the note-only fallback and telemetry', async () => {
    const res = await refine('tests failed');
    const concrete = (res.suggestions || []).filter((s) =>
      ['fix_test_assertion', 'fix_numeric_assertion', 'add_search_pattern'].includes(s.type));
    expect(concrete).toEqual([]);
    const fallback = mockEmit.mock.calls.filter((c) => c[0] === 'refine.note_only_fallback');
    expect(fallback).toHaveLength(1);
    expect(fallback[0][2]).toMatchObject({ reason: 'test_failed_no_concrete_suggestion' });
  });

  it('skips a critical issue with changedByThisRun false and keeps the note-only fallback', async () => {
    const res = await refine(`status: static_analysis_failed\nissues: ${JSON.stringify([NON_BLOCKING])}`);
    const fixes = (res.suggestions || []).filter((s) => s.type === 'fix_test_assertion');
    expect(fixes).toEqual([]);
    const fallback = mockEmit.mock.calls.filter((c) => c[0] === 'refine.note_only_fallback');
    expect(fallback).toHaveLength(1);
    expect(fallback[0][2]).toMatchObject({ reason: 'test_failed_no_concrete_suggestion' });
  });
});

describe('refine apply of a static-analysis fix_test_assertion', () => {
  let root;
  const ID = 'backlog.fix.static-gate-approved-fixture';
  const BODY = '\n\n## Problem\n\nFix src/target.mjs.\n';
  const block = (fm) => ['---', yaml.dump(fm, { lineWidth: -1 }).trim(), '---'].join('\n');

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-static-gate-apply-'));
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    const fm = {
      id: ID,
      title: 'Fixture',
      phase: 'arch-approved',
      arch_verdict: 'approved',
      // TEST_FILE is listed so the fixture stays valid if refine-apply refuses a test-fix for a file outside targetFiles
      // (backlog.fix.refine-apply-test-fix-target-scope).
      targetFiles: [{ path: 'src/target.mjs', op: 'edit' }, { path: TEST_FILE, op: 'edit' }],
      testRequirements: ['target does the thing'],
    };
    const approved = {
      ...fm,
      arch_subject: noteSubjectDigest(parseFrontmatter(block(fm) + BODY)),
      arch_subject_version: String(ARCH_SUBJECT_VERSION),
    };
    fs.writeFileSync(path.join(root, 'notes', `${ID}.md`), block(approved) + BODY);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('records the analyzer message as a planner-note test-fix item on an approved story', async () => {
    const notePath = path.join(root, 'notes', `${ID}.md`);
    const before = fs.readFileSync(notePath, 'utf8');
    const [suggestion] = deriveStaticAnalysisRefinementSuggestions([CRITICAL]);
    const res = await runRefineApplyTool({ projectRoot: root, problemId: ID, refinements: [suggestion], projectId: 'fixture-project' });
    expect(res.ok, JSON.stringify(res)).not.toBe(false);
    const items = readPlannerNote(root, ID).items || [];
    const testFixes = items.filter((i) => i.kind === 'test-fix' && String(i.content).includes(MESSAGE));
    expect(testFixes).toHaveLength(1);
    expect(fs.readFileSync(notePath, 'utf8')).toBe(before);
  });
});

describe('governor-build.md static_analysis_failed routing', () => {
  const step6 = BUILD_PROMPT.slice(
    BUILD_PROMPT.indexOf('6. mcp__rks__rks_exec'),
    BUILD_PROMPT.indexOf('6a. **Refine-retry loop**'),
  );
  const step6a = BUILD_PROMPT.slice(
    BUILD_PROMPT.indexOf('6a. **Refine-retry loop**'),
    BUILD_PROMPT.indexOf('7. mcp__rks__rks_story_ship'),
  );

  it('step 6 routes static_analysis_failed to step 6a', () => {
    const routing = step6.split('\n').filter((l) => l.includes('static_analysis_failed') && l.includes('step 6a'));
    expect(routing).toHaveLength(1);
  });

  it('step 6a passes issues and refinementSuggestions into the refine context', () => {
    const contextLines = step6a.split('\n').filter((l) =>
      l.includes('static_analysis_failed')
      && l.includes('issues: <JSON.stringify(issues)>')
      && l.includes('refinementSuggestions: <JSON.stringify(refinementSuggestions)>')
      && l.includes('rks_refine'));
    expect(contextLines).toHaveLength(1);
  });

  const rules = BUILD_PROMPT.slice(
    BUILD_PROMPT.indexOf('\n## Rules'),
    BUILD_PROMPT.indexOf('\n## The Brief Is Not Evidence'),
  );
  const exhaustionLines = (block) => block.split('\n').filter((l) => l.includes("error: 'static_analysis_failed'"));

  it('step 6a and Rules give the static_analysis_failed exhaustion return with no testsFailed', () => {
    const inStep6a = exhaustionLines(step6a);
    const inRules = exhaustionLines(rules);
    expect(inStep6a).toHaveLength(1);
    expect(inRules).toHaveLength(1);
    expect(inStep6a[0]).not.toMatch(/testsFailed:\s*true/);
    expect(inRules[0]).not.toMatch(/testsFailed:\s*true/);
    expect(inStep6a[0]).toMatch(/status: 'failed', error: 'static_analysis_failed', issues, attempts, partialDiffPath, refinementSuggestions, summary/);
    expect(inRules[0]).toMatch(/status: 'failed', error: 'static_analysis_failed', issues, attempts, partialDiffPath, refinementSuggestions, summary/);
    expect(step6a).toContain('2 failed refine-retry attempts');
  });

  it('the 6a entry sentence and one Rules line admit static_analysis_failed into the loop', () => {
    const entry = BUILD_PROMPT.split('\n').filter((l) => l.includes('do NOT stop immediately'));
    expect(entry).toHaveLength(1);
    expect(entry[0]).toContain("status: 'static_analysis_failed'");
    expect(entry[0]).toContain('testsFailed: true');
    expect(entry[0]).toContain('pre_apply_baseline');
    const admit = rules.split('\n').filter((l) => l.includes('static_analysis_failed') && l.includes('step 6a'));
    expect(admit).toHaveLength(1);
    expect(admit[0]).toContain("trigger 'test_failed'");
    expect(admit[0]).not.toContain("error: 'static_analysis_failed'");
    expect(admit[0]).not.toContain('Test failure with retries remaining');
    expect(admit[0]).not.toContain('pre_apply_baseline');
    expect(rules).toContain("\n- Error → STOP. Return { status: 'failed', error, summary }. Do not retry or work around.\n");
  });
});
