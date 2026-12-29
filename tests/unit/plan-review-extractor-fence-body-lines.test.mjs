import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractAuthoredBlocks, reviewPlan } from '../../packages/mcp-rks/src/server/plan-quality.mjs';

// backlog.fix.plan-review-extractor-blanks-fence-lines-in-block-bodies.
// Block markers, headings and fence lines are built by concatenation, so no line of this file is
// itself a block directive, a heading or a fence line when the file sits inside a story note.
const AT = '@@';
const TICKS = '`'.repeat(3);
const NL = '\n';
const DOC = 'doc.md';
const CODE = 'npx vitest run --config vitest.config.integration.mjs';
const CODE_NEW = 'npx vitest run --config vitest.config.workflow.mjs';
const DOC_BODY = ['Doc', '', 'Run:', '', TICKS + 'bash', CODE, TICKS, '', 'End.', ''].join(NL);
const TF = [{ path: DOC, op: 'edit' }];

const heading = (label) => '#'.repeat(3) + ' ' + label;
const atBlock = (label, search, replace) =>
  [heading(label), '', AT + 'SEARCH', ...search, AT + 'REPLACE', ...replace, AT + 'END', ''].join(NL);
const step = (search, replace) => ({ action: 'search_replace', path: DOC, edits: [{ search, replace }] });
const shortfalls = (r) => (r.errors || []).filter((e) => e.check === 'authored_block_shortfall');

let root;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-fence-body-'));
  fs.writeFileSync(path.join(root, DOC), DOC_BODY);
});
afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const review = (body, steps) =>
  reviewPlan({ projectRoot: root, plan: { steps }, targetFiles: TF, checkExecutableSteps: true, authoredStoryBody: body });

const FENCED_SEARCH = TICKS + 'bash' + NL + CODE;
const FENCED_REPLACE = TICKS + 'bash' + NL + CODE_NEW;
const fencedBody = atBlock(DOC, [TICKS + 'bash', CODE], [TICKS + 'bash', CODE_NEW]);

describe('extractAuthoredBlocks fence lines inside block bodies', () => {
  it('keeps the fence opener line in the search and replace text', () => {
    const blocks = extractAuthoredBlocks(fencedBody);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('at_marker');
    expect(blocks[0].label).toBe(DOC);
    expect(blocks[0].search).toBe(FENCED_SEARCH);
    expect(blocks[0].replace).toBe(FENCED_REPLACE);
  });

  it('a plan with the same fence-plus-code SEARCH raises no authored_block_shortfall', async () => {
    const r = await review(fencedBody, [step(FENCED_SEARCH, FENCED_REPLACE)]);
    expect(shortfalls(r)).toEqual([]);
  });

  it('a plan SEARCH that omits the fence line still raises authored_block_shortfall', async () => {
    const r = await review(fencedBody, [step(CODE, CODE_NEW)]);
    const found = shortfalls(r);
    expect(found).toHaveLength(1);
    expect(found[0].file).toBe(DOC);
    expect(found[0].matched).toBe(0);
    expect(found[0].severity).toBe('error');
  });

  it('a body wrapped in its own fence pair keeps the blanked reading', () => {
    const body = atBlock(DOC, [TICKS + 'js', 'const x = 1;', TICKS], [TICKS + 'js', 'const x = 2;', TICKS]);
    const blocks = extractAuthoredBlocks(body);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].search).toBe(['', 'const x = 1;', ''].join(NL));
    expect(blocks[0].replace).toBe(['', 'const x = 2;', ''].join(NL));
    expect(blocks[0].search).not.toContain(TICKS);
  });

  it('markers inside a fence wrapping the whole block still bind to the label', () => {
    const body = [heading(DOC), '', TICKS, AT + 'SEARCH', CODE, AT + 'REPLACE', CODE_NEW, AT + 'END', TICKS, ''].join(NL);
    const blocks = extractAuthoredBlocks(body);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('at_marker');
    expect(blocks[0].label).toBe(DOC);
    expect(blocks[0].search).toBe(CODE);
    expect(blocks[0].replace).toBe(CODE_NEW);
  });
});
