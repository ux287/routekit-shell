/**
 * backlog.fix.refine-apply-test-fix-target-scope
 *
 * rks_refine_apply never steers a plan (planner note) or a story (story-note hint)
 * toward a test file outside the story's frontmatter targetFiles. Both
 * fix_test_assertion write sites share one normalized membership predicate.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { runRefineApplyTool, fileInTargetFiles } from '../../packages/mcp-rks/src/server/refine.mjs';
import { ARCH_SUBJECT_VERSION, noteSubjectDigest } from '../../packages/mcp-rks/src/workflow/arch-verdict.mjs';
import { parseFrontmatter, splitNoteFrontmatter } from '../../packages/mcp-rks/src/shared/frontmatter.mjs';
import { TEST_FIX_HEADING_PREFIX } from '../../packages/mcp-rks/src/shared/refine-shapes.mjs';

const ID = 'backlog.fix.test-fix-scope-fixture';
const SRC = 'src/beta.mjs';
const LISTED = 'tests/unit/beta.test.mjs';
const OUTSIDE = 'tests/unit/other.test.mjs';
const TESTFILES_ONLY = 'tests/unit/listed-in-testfiles.test.mjs';
const TF = [{ path: SRC, op: 'edit' }, { path: LISTED, op: 'edit' }];
const BODY = '\n\n## Problem\n\nFix src/beta.mjs.\n';
const SNIPPET = { type: 'add_code_snippet', data: { file: SRC } };
const FETCH = { type: 'disk_fetch_context', data: { file: SRC } };

const roots = [];
afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

const block = (fm) => ['---', yaml.dump(fm, { lineWidth: -1 }).trim(), '---'].join('\n');

// approved: true builds an ARCH-approved story whose approval is current, so apply writes the
// planner note; approved: false builds a ready story, so apply writes the story-note hint.
function makeRoot({ approved }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rks-test-fix-scope-')));
  roots.push(root);
  for (const d of ['notes', 'src', 'tests/unit']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, SRC), 'export const beta = 1;\n');
  for (const f of [LISTED, OUTSIDE, TESTFILES_ONLY]) fs.writeFileSync(path.join(root, f), 'expect(beta).toBe(1);\n');
  const fm = {
    id: ID,
    title: 'Fixture',
    phase: approved ? 'arch-approved' : 'ready',
    targetFiles: TF,
    testFiles: [LISTED, TESTFILES_ONLY],
    testRequirements: ['beta does the thing'],
  };
  let front = fm;
  if (approved) {
    const withVerdict = { ...fm, arch_verdict: 'approved' };
    front = {
      ...withVerdict,
      ['arch_subject']: noteSubjectDigest(parseFrontmatter(block(withVerdict) + BODY)),
      ['arch_subject_version']: String(ARCH_SUBJECT_VERSION),
    };
  }
  fs.writeFileSync(path.join(root, 'notes', `${ID}.md`), block(front) + BODY);
  return root;
}

const notePath = (root) => path.join(root, 'notes', `${ID}.md`);
const plannerNotePath = (root) => path.join(root, 'notes', `${ID}.planner-note.md`);
const apply = (root, refinements) => runRefineApplyTool({ projectRoot: root, problemId: ID, refinements, projectId: 'fixture-project' });
const fix = (file) => ({ type: 'fix_test_assertion', data: { file, line: 3, reason: 'Expected 2, received 1.' } });
const refusals = (res) => (res.applied || []).filter((a) => a.cause === 'file_not_in_target_files');
const testFixItems = (res) => (res.plannerNoteItemsAdded || []).filter((i) => i.kind === 'test-fix');
const noteText = (root) => fs.readFileSync(notePath(root), 'utf8');
const fixHeadings = (root) => splitNoteFrontmatter(noteText(root)).body.split(TEST_FIX_HEADING_PREFIX).length - 1;
const targetFilesOf = (root) => yaml.load(splitNoteFrontmatter(noteText(root)).frontmatter).targetFiles;
const refusalShape = (file) => expect.objectContaining({
  type: 'fix_test_assertion',
  inapplicable: true,
  cause: 'file_not_in_target_files',
  file,
  recovery: 'amend_target_files',
});

// Each form maps a project root to the data.file the refinement carries.
const LISTED_FORMS = [
  () => LISTED,
  () => `./${LISTED}`,
  (root) => path.join(root, LISTED),
];
const ESCAPING_FORMS = [
  () => `tests/../${LISTED}`,
  () => `../elsewhere/${LISTED}`,
  (root) => path.join(path.dirname(root), 'elsewhere', LISTED),
];

describe('refine-apply fix_test_assertion scope - planner-note path', () => {
  it('out-of-scope file writes no test-fix item and returns the file_not_in_target_files entry', async () => {
    const root = makeRoot({ approved: true });
    const res = await apply(root, [fix(OUTSIDE)]);
    expect(testFixItems(res)).toEqual([]);
    expect(fs.existsSync(plannerNotePath(root))).toBe(false);
    expect(refusals(res)).toEqual([refusalShape(OUTSIDE)]);
  });

  it('listed file still records a test-fix item as path, ./path and absolute path', async () => {
    const got = [];
    for (const form of LISTED_FORMS) {
      const root = makeRoot({ approved: true });
      const res = await apply(root, [fix(form(root))]);
      got.push([testFixItems(res).length, refusals(res).length]);
    }
    expect(got).toEqual([[1, 0], [1, 0], [1, 0]]);
  });

  it('dot-dot and outside-root paths are refused even when the tail matches a listed path', async () => {
    const got = [];
    for (const form of ESCAPING_FORMS) {
      const root = makeRoot({ approved: true });
      const file = form(root);
      const res = await apply(root, [fix(file)]);
      got.push([testFixItems(res).length, refusals(res).length, refusals(res)[0]?.file === file]);
    }
    expect(got).toEqual([[0, 1, true], [0, 1, true], [0, 1, true]]);
  });

  it('a file listed only in testFiles is refused', async () => {
    const root = makeRoot({ approved: true });
    const res = await apply(root, [fix(TESTFILES_ONLY)]);
    expect(testFixItems(res)).toEqual([]);
    expect(refusals(res)).toEqual([refusalShape(TESTFILES_ONLY)]);
  });

  it('refusal names the file and the amendment route and leaves the story note byte-identical', async () => {
    const root = makeRoot({ approved: true });
    const before = fs.readFileSync(notePath(root));
    const res = await apply(root, [fix(OUTSIDE)]);
    const [entry] = refusals(res);
    expect(entry).toBeDefined();
    expect(String(entry.result)).toContain(OUTSIDE);
    expect(String(entry.result)).toMatch(/targetFiles/);
    expect(String(entry.result)).toMatch(/\bPO\b/);
    expect(String(entry.result)).toMatch(/\bQA\b/);
    expect(String(entry.result)).toMatch(/\bARCH\b/);
    expect(fs.readFileSync(notePath(root)).equals(before)).toBe(true);
  });

  it('mixed call applies the other refinements and the in-scope fix', async () => {
    const root = makeRoot({ approved: true });
    const res = await apply(root, [FETCH, fix(LISTED), fix(OUTSIDE)]);
    expect((res.plannerNoteItemsAdded || []).map((i) => i.kind).sort()).toEqual(['context', 'test-fix']);
    expect(testFixItems(res).map((i) => i.path)).toEqual([LISTED]);
    expect(refusals(res)).toEqual([refusalShape(OUTSIDE)]);
  });
});

describe('refine-apply fix_test_assertion scope - story-note path', () => {
  it('out-of-scope file writes no Test Fix Required section and returns the file_not_in_target_files entry', async () => {
    const root = makeRoot({ approved: false });
    const before = noteText(root);
    const res = await apply(root, [SNIPPET, fix(OUTSIDE)]);
    // The snippet reaches the note, so the note was written and a section could have landed.
    expect(noteText(root)).not.toBe(before);
    expect(noteText(root)).not.toContain(`${TEST_FIX_HEADING_PREFIX}${OUTSIDE}`);
    expect(refusals(res)).toEqual([refusalShape(OUTSIDE)]);
  });

  it('listed file still writes one Test Fix Required section as path, ./path and absolute path', async () => {
    const got = [];
    for (const form of LISTED_FORMS) {
      const root = makeRoot({ approved: false });
      const res = await apply(root, [SNIPPET, fix(form(root))]);
      got.push([fixHeadings(root), refusals(res).length]);
    }
    expect(got).toEqual([[1, 0], [1, 0], [1, 0]]);
  });

  it('dot-dot and outside-root paths are refused even when the tail matches a listed path', async () => {
    const got = [];
    for (const form of ESCAPING_FORMS) {
      const root = makeRoot({ approved: false });
      const file = form(root);
      const res = await apply(root, [SNIPPET, fix(file)]);
      got.push([fixHeadings(root), refusals(res).length, refusals(res)[0]?.file === file]);
    }
    expect(got).toEqual([[0, 1, true], [0, 1, true], [0, 1, true]]);
  });

  it('a file listed only in testFiles is refused', async () => {
    const root = makeRoot({ approved: false });
    const res = await apply(root, [SNIPPET, fix(TESTFILES_ONLY)]);
    expect(fixHeadings(root)).toBe(0);
    expect(refusals(res)).toEqual([refusalShape(TESTFILES_ONLY)]);
  });

  it('refusal names the file and the amendment route and leaves targetFiles unchanged', async () => {
    const root = makeRoot({ approved: false });
    const before = targetFilesOf(root);
    const res = await apply(root, [SNIPPET, fix(OUTSIDE)]);
    const [entry] = refusals(res);
    expect(entry).toBeDefined();
    expect(String(entry.result)).toContain(OUTSIDE);
    expect(String(entry.result)).toMatch(/targetFiles/);
    expect(String(entry.result)).toMatch(/\bPO\b/);
    expect(String(entry.result)).toMatch(/\bQA\b/);
    expect(String(entry.result)).toMatch(/\bARCH\b/);
    expect(targetFilesOf(root)).toEqual(before);
  });

  it('mixed call applies the other refinements and the in-scope fix', async () => {
    const root = makeRoot({ approved: false });
    const res = await apply(root, [SNIPPET, fix(LISTED), fix(OUTSIDE)]);
    expect(noteText(root)).toContain(`${TEST_FIX_HEADING_PREFIX}${LISTED} (line 3)`);
    expect(noteText(root)).not.toContain(`${TEST_FIX_HEADING_PREFIX}${OUTSIDE}`);
    expect(fixHeadings(root)).toBe(1);
    expect(refusals(res)).toEqual([refusalShape(OUTSIDE)]);
  });
});

describe('refine-apply fix_test_assertion scope - one predicate', () => {
  it('fileInTargetFiles admits only normalized listed paths', () => {
    const root = path.join(os.tmpdir(), 'rks-test-fix-scope-predicate');
    const inputs = [
      LISTED,
      `./${LISTED}`,
      path.join(root, LISTED),
      LISTED.split('/').join('\\'),
      OUTSIDE,
      `tests/../${LISTED}`,
      `../elsewhere/${LISTED}`,
      path.join(path.dirname(root), 'elsewhere', LISTED),
      '',
      TESTFILES_ONLY,
    ];
    expect(inputs.map((f) => fileInTargetFiles(TF, f, root))).toEqual([true, true, true, true, false, false, false, false, false, false]);
  });

  it('both write sites refuse exactly when fileInTargetFiles returns false', async () => {
    const forms = [...LISTED_FORMS, () => OUTSIDE, () => `tests/../${LISTED}`, () => TESTFILES_ONLY];
    const planner = [];
    const story = [];
    const predicate = [];
    for (const form of forms) {
      const pr = makeRoot({ approved: true });
      const sr = makeRoot({ approved: false });
      planner.push(refusals(await apply(pr, [fix(form(pr))])).length === 0);
      story.push(refusals(await apply(sr, [SNIPPET, fix(form(sr))])).length === 0);
      predicate.push(fileInTargetFiles(TF, form(sr), sr));
    }
    expect(predicate).toEqual([true, true, true, false, false, false]);
    expect(planner).toEqual(predicate);
    expect(story).toEqual(predicate);
  });
});
