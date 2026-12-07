/**
 * backlog.fix.phase-repair-disposition-multiline-reference-pin
 *
 * checkSuppressedRecordGate refuses a covered_elsewhere, accepted_gap or deferred disposition
 * whose reference contains an interior newline or carriage return, and accepts a single-line
 * reference of each kind (positive control). Pins existing behaviour: nonEmptyLine and the
 * deferred storyId regex in packages/mcp-rks/src/workflow/auto-phase.mjs.
 *
 * No subprocess is spawned in this file.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', () => ({
  loadEnv: vi.fn(() => ({ anthropicKey: 'test-key-not-a-real-credential' })),
  createAnthropicClient: vi.fn(() => ({ stub: true })),
  callAnthropicChat: vi.fn(async () => {
    throw new Error('no reviewer call is expected in this file');
  }),
  DEFAULT_LLM_TIMEOUT_MS: 30_000,
}));
vi.mock('@routekit/rag', () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));

const autoPhase = await import('../../packages/mcp-rks/src/workflow/auto-phase.mjs');

const roots = [];
const tmpRoot = (prefix) => {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(r);
  return r;
};
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

describe('dispositions refuse a multi-line reference', () => {
  it('covered_elsewhere, accepted_gap and deferred each refuse a reference with an interior newline or carriage return', () => {
    const notesDir = path.join(tmpRoot('disposition-multiline-notes-'), 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'backlog.feat.follow-up.md'), '---\nid: "backlog.feat.follow-up"\n---\n\nbody\n');
    const record = { status: 'suppressed_review', enforcementFiles: [], notCovered: ['AC1 does a thing'] };
    const problemFor = (kind, reference) => {
      const r = autoPhase.checkSuppressedRecordGate(record, {
        dispositions: [{ criterion: 'AC1 does a thing', kind, reference }],
        notesDir,
      });
      if (r.ok) return 'accepted';
      return r.refusal.invalidDispositions?.[0]?.problem ?? r.refusal.reason;
    };
    // Positive controls: each kind accepts a single-line reference, so the refusals below are not vacuous.
    expect([
      problemFor('covered_elsewhere', 'tests/unit/a.test.mjs'),
      problemFor('accepted_gap', 'manual check'),
      problemFor('deferred', 'backlog.feat.follow-up'),
    ]).toEqual(['accepted', 'accepted', 'accepted']);
    expect([
      problemFor('covered_elsewhere', 'a\nb'),
      problemFor('covered_elsewhere', 'a\rb'),
      problemFor('accepted_gap', 'a\nb'),
      problemFor('accepted_gap', 'a\rb'),
      problemFor('deferred', 'a\nb'),
      problemFor('deferred', 'a\rb'),
      problemFor('deferred', 'backlog.feat.follow-up\nb'),
      problemFor('deferred', 'backlog.feat.follow-up\rb'),
    ]).toEqual([
      'covered_elsewhere_needs_citation',
      'covered_elsewhere_needs_citation',
      'accepted_gap_needs_reason',
      'accepted_gap_needs_reason',
      'deferred_story_note_not_found',
      'deferred_story_note_not_found',
      'deferred_story_note_not_found',
      'deferred_story_note_not_found',
    ]);
  });
});
