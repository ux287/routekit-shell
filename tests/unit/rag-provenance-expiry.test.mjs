import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Isolate the session store BEFORE importing: session-state.mjs resolves its
// paths at import time.
const TEST_PROJECT_DIR = path.join(process.cwd(), '.tmp-test-rag-provenance-expiry');
delete process.env.ROUTEKIT_PROJECT_ROOT;
delete process.env.RKS_PROJECT_ROOT;
process.env.CLAUDE_PROJECT_DIR = TEST_PROJECT_DIR;

const {
  RAG_PROVENANCE_TTL_MS,
  loadSessionState,
  saveSessionState,
  addRagSourcedPath,
  addUserSpecifiedPath,
  recordWrittenPath,
  setPlanContext,
  hasValidProvenance,
  advanceTurn,
} = await import('../../packages/mcp-rks/src/shared/session-state.mjs');
const { classifyReadIntent } = await import('../../packages/mcp-rks/src/shared/read-classification.mjs');
const hooksSessionState = await import('../../packages/hooks/lib/session-state.mjs');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE_DIR = path.join(TEST_PROJECT_DIR, '.rks', 'session');

const SESSION_STATE_COPIES = [
  'packages/hooks/lib/session-state.mjs',
  'packages/mcp-rks/src/shared/session-state.mjs',
  '.routekit/hooks/lib/session-state.mjs',
  'templates/generic/.routekit/hooks/lib/session-state.mjs',
];
const READ_CLASSIFICATION_COPIES = [
  'packages/hooks/lib/read-classification.mjs',
  'packages/mcp-rks/src/shared/read-classification.mjs',
  '.routekit/hooks/lib/read-classification.mjs',
  'templates/generic/.routekit/hooks/lib/read-classification.mjs',
];

function staleTimestamp() {
  return Date.now() - RAG_PROVENANCE_TTL_MS - 5000;
}

// Rewrite the timestamp of the rag entry recorded with `query`.
// A `timestamp` of undefined removes the field entirely.
function setRagTimestamp(query, timestamp) {
  const s = loadSessionState();
  const entry = s.ragSourcedPaths.find((e) => e.query === query);
  expect(entry, `rag entry for query ${query} must exist before backdating`).toBeDefined();
  if (timestamp === undefined) delete entry.timestamp;
  else entry.timestamp = timestamp;
  saveSessionState(s);
}

function classify(targetPath) {
  return classifyReadIntent({ targetPath, toolName: 'Read', config: { mode: 'block' } });
}

describe('rag provenance expiry', () => {
  beforeEach(() => {
    fs.rmSync(TEST_PROJECT_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TEST_PROJECT_DIR, { recursive: true, force: true });
  });

  it('exports RAG_PROVENANCE_TTL_MS as 30 minutes from both packages copies', () => {
    expect(RAG_PROVENANCE_TTL_MS).toBe(30 * 60 * 1000);
    expect(hooksSessionState.RAG_PROVENANCE_TTL_MS).toBe(1800000);
  });

  it('grants a rag entry younger than the TTL', () => {
    addRagSourcedPath('/fresh.mjs', 'fresh-q');
    setRagTimestamp('fresh-q', Date.now() - 60000);
    const result = hasValidProvenance('/fresh.mjs');
    expect(result.valid).toBe(true);
    expect(result.source).toBe('rag');
  });

  it('does not grant a rag entry older than the TTL', () => {
    addRagSourcedPath('/stale.mjs', 'stale-q');
    setRagTimestamp('stale-q', staleTimestamp());
    const result = hasValidProvenance('/stale.mjs');
    expect(result.source).not.toBe('rag');
    expect(result.valid).toBe(false);
  });

  it('does not grant a rag entry with no timestamp', () => {
    addRagSourcedPath('/no-ts.mjs', 'nots-q');
    setRagTimestamp('nots-q', undefined);
    const result = hasValidProvenance('/no-ts.mjs');
    expect(result.source).not.toBe('rag');
    expect(result.valid).toBe(false);
  });

  it('an expired rag entry does not mask plan provenance', () => {
    setPlanContext('plan-mask', ['/planned.mjs']);
    addRagSourcedPath('/planned.mjs', 'plan-q');
    setRagTimestamp('plan-q', staleTimestamp());
    const result = hasValidProvenance('/planned.mjs');
    expect(result.valid).toBe(true);
    expect(result.source).toBe('plan');
  });

  it('an expired rag entry does not mask a fresh write-ledger entry', () => {
    recordWrittenPath('/written.mjs');
    addRagSourcedPath('/written.mjs', 'write-q');
    setRagTimestamp('write-q', staleTimestamp());
    const result = hasValidProvenance('/written.mjs');
    expect(result.valid).toBe(true);
    expect(result.source).toBe('session_write');
  });

  it('classifyReadIntent allows a non-expired rag entry as rag_sourced', () => {
    addRagSourcedPath('/cls/fresh.js', 'cls-fresh-q');
    expect(classify('/cls/fresh.js').reason).toBe('rag_sourced');
  });

  it('classifyReadIntent does not allow an expired rag entry as rag_sourced', () => {
    addRagSourcedPath('/cls/stale.js', 'cls-stale-q');
    setRagTimestamp('cls-stale-q', staleTimestamp());
    expect(classify('/cls/stale.js').reason).not.toBe('rag_sourced');
  });

  it('re-researching an expired path refreshes its timestamp and grants it again', () => {
    addRagSourcedPath('/slide.mjs', 'slide-q');
    setRagTimestamp('slide-q', staleTimestamp());
    expect(hasValidProvenance('/slide.mjs').source).not.toBe('rag');

    const before = Date.now();
    addRagSourcedPath('/slide.mjs', 'slide-q');
    const result = hasValidProvenance('/slide.mjs');
    expect(result.valid).toBe(true);
    expect(result.source).toBe('rag');
    const entry = loadSessionState().ragSourcedPaths.find((e) => e.query === 'slide-q');
    expect(entry.timestamp).toBeGreaterThanOrEqual(before);
  });

  it('a fresh rag entry does not decay by turns', () => {
    addRagSourcedPath('/turns.mjs', 'turns-q');
    for (let i = 0; i < 20; i++) advanceTurn();
    const result = hasValidProvenance('/turns.mjs');
    expect(result.valid).toBe(true);
    expect(result.source).toBe('rag');
  });

  it('loadSessionState drops expired and timestamp-less rag entries', () => {
    addRagSourcedPath('/keep.mjs', 'keep-q');
    addRagSourcedPath('/old.mjs', 'old-q');
    addRagSourcedPath('/nots.mjs', 'prune-nots-q');
    setRagTimestamp('old-q', staleTimestamp());
    setRagTimestamp('prune-nots-q', undefined);
    const queries = loadSessionState().ragSourcedPaths.map((e) => e.query);
    expect(queries).toEqual(['keep-q']);
  });

  it('user-specified paths older than the rag TTL are still granted', () => {
    addUserSpecifiedPath('/user-old.mjs', 'the user named this file');
    const s = loadSessionState();
    for (const e of s.userSpecifiedPaths) e.timestamp = Date.now() - 2 * RAG_PROVENANCE_TTL_MS;
    saveSessionState(s);
    const result = hasValidProvenance('/user-old.mjs');
    expect(result.valid).toBe(true);
    expect(result.source).toBe('user');
    expect(loadSessionState().userSpecifiedPaths).toHaveLength(1);
  });

  it('all four session-state.mjs copies export the 30-minute constant', () => {
    const missing = [];
    for (const rel of SESSION_STATE_COPIES) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      if (!src.includes('export const RAG_PROVENANCE_TTL_MS = 30 * 60 * 1000;')) missing.push(rel);
    }
    expect(SESSION_STATE_COPIES).toHaveLength(4);
    expect(missing).toEqual([]);
  });

  it('all four read-classification.mjs copies use the rag TTL and keep isExpired for user paths', () => {
    const failures = [];
    for (const rel of READ_CLASSIFICATION_COPIES) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      if (!src.includes('RAG_PROVENANCE_TTL_MS')) failures.push(rel + ': missing RAG_PROVENANCE_TTL_MS');
      if (src.includes('ragProvenance && !isExpired(')) failures.push(rel + ': rag step still gated by isExpired');
      if (!src.includes('function isExpired(entry, state) {')) failures.push(rel + ': isExpired definition changed');
      if (!src.includes('userProvenance && !isExpired(userProvenance, state)')) failures.push(rel + ': user step no longer uses isExpired');
    }
    expect(READ_CLASSIFICATION_COPIES).toHaveLength(4);
    expect(failures).toEqual([]);
  });
});
