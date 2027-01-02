/**
 * backlog.fix.review-call-reviewer-doc-comment-placement
 * Source-text test: the 'Call the reviewer LLM' JSDoc sits directly above
 * callReviewer, not above the REVIEW_CALL_RESEND_CAUSES JSDoc. Line-relative
 * assertions over the full source; no fixed-size source windows, no line numbers.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LINES = readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/review.mjs'), 'utf8').split('\n');

const COMMENT_LINE = ' * Call the reviewer LLM';
const FN_LINE = 'async function callReviewer({ prompt, policy, projectId, problemId }) {';
const RESEND_DOC_LINE = ' * The reviewer-call failure causes a second attempt can clear: a transport failure';

describe('review.mjs callReviewer doc comment placement', () => {
  it('AC1: the comment appears exactly once, opened by /** and followed by */ then async function callReviewer', () => {
    const idxs = LINES.map((l, i) => (l === COMMENT_LINE ? i : -1)).filter((i) => i >= 0);
    expect(idxs).toHaveLength(1);
    expect(LINES[idxs[0] - 1]).toBe('/**');
    expect(LINES[idxs[0] + 1]).toBe(' */');
    expect(LINES[idxs[0] + 2]).toBe(FN_LINE);
  });

  it('AC2: the REVIEW_CALL_RESEND_CAUSES JSDoc opener is preceded by a blank line, not a closed JSDoc', () => {
    const idxs = LINES.map((l, i) => (l === RESEND_DOC_LINE ? i : -1)).filter((i) => i >= 0);
    expect(idxs).toHaveLength(1);
    const open = idxs[0] - 1;
    expect(LINES[open]).toBe('/**');
    expect(LINES[open - 1]).not.toBe(' */');
    expect(LINES[open - 1].trim()).toBe('');
  });
});
