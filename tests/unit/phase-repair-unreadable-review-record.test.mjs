/**
 * backlog.fix.phase-repair-unreadable-review-record-refuses
 *
 * readTruncatedReviewRecord recognises only the truncated and suppressed statuses and every
 * unreadable marker names its recordFile; rks_phase_repair refuses with review_record_unreadable
 * instead of advancing past a record it cannot trust.
 *
 * Repair fixtures are real git repositories with a bare remote (harness shape copied from
 * tests/unit/suppression-review-record-all-reasons.test.mjs). Every git spawn passes an
 * explicit timeout.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const GIT_TIMEOUT_MS = 120_000;

const h = vi.hoisted(() => ({ repairRoot: null }));

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', () => ({
  loadEnv: vi.fn(() => ({ anthropicKey: 'test-key-not-a-real-credential' })),
  createAnthropicClient: vi.fn(() => ({ stub: true })),
  callAnthropicChat: vi.fn(async () => {
    throw new Error('no reviewer call is expected in this file');
  }),
  DEFAULT_LLM_TIMEOUT_MS: 30_000,
}));
vi.mock('../../packages/mcp-rks/src/server/project.mjs', async (io) => ({
  ...(await io()),
  loadContext: vi.fn(async (projectId) => ({ record: { id: projectId, root: h.repairRoot }, projectJson: {} })),
  getBranchConfig: vi.fn(() => ({ integration: 'staging' })),
}));
vi.mock('@routekit/rag', () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));

const autoPhase = await import('../../packages/mcp-rks/src/workflow/auto-phase.mjs');
const { createHandlerRegistry } = await import('../../packages/mcp-rks/src/server/handlers/registry.mjs');
const { registerGovernanceHandlers } = await import('../../packages/mcp-rks/src/server/handlers/governance.mjs');
const { parseFrontmatter } = await import('../../packages/mcp-rks/src/dendron.mjs');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const roots = [];
const tmpRoot = (prefix) => {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(r);
  return r;
};
afterEach(() => {
  h.repairRoot = null;
  while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });

const ENF_FILE = '.routekit/hooks/x.mjs';

/** Story note committed at arch-approved; a Story: trailer commit changing an enforcement file. */
function setupRepairRoot(id) {
  const r = tmpRoot('unreadable-record-repair-');
  const remote = tmpRoot('unreadable-record-remote-');
  g(remote, ['init', '--bare', '-b', 'staging']);
  g(r, ['init', '-b', 'staging']);
  g(r, ['config', 'user.email', 't@t']);
  g(r, ['config', 'user.name', 't']);
  g(r, ['config', 'commit.gpgsign', 'false']);
  g(r, ['remote', 'add', 'origin', remote]);
  fs.mkdirSync(path.join(r, 'notes'), { recursive: true });
  fs.writeFileSync(
    path.join(r, 'notes', `${id}.md`),
    `---\nid: "${id}"\ntitle: "T"\ncreated: 1\nupdated: 2\nphase: "arch-approved"\n---\n\n## Problem\n\nbody\n`,
  );
  fs.writeFileSync(path.join(r, 'README.md'), 'fixture\n');
  g(r, ['add', '-A']);
  g(r, ['commit', '-m', 'chore: fixture base']);
  const base = g(r, ['rev-parse', 'HEAD']).trim();
  fs.mkdirSync(path.join(r, '.routekit', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(r, ENF_FILE), '// hook changed\n');
  g(r, ['add', '-A']);
  g(r, ['commit', '-m', `feat(off-rail): work\n\nSession: abc\nStory: ${id}`]);
  const sha = g(r, ['rev-parse', 'HEAD']).trim();
  g(r, ['push', '-u', 'origin', 'staging']);
  h.repairRoot = r;
  return { root: r, base, sha };
}

const recordRel = (id) => path.join('.rks', 'state', 'truncated-review', `${id}.json`);
const recordAbs = (root, id) => path.join(root, recordRel(id));
function writeRecordText(root, id, text) {
  fs.mkdirSync(path.dirname(recordAbs(root, id)), { recursive: true });
  fs.writeFileSync(recordAbs(root, id), text);
}
const writeRecord = (root, id, rec) => writeRecordText(root, id, `${JSON.stringify(rec, null, 2)}\n`);

/** An enforcement record carrying the given stored status. */
const enforcementRecord = (id, fx, status) => ({
  storyId: id,
  status,
  reason: 'block_severity_finding: enforcement_modification',
  notCovered: [],
  uncertain: [],
  findings: [{ category: 'enforcement_modification', file: ENF_FILE, message: 'hook changed' }],
  reviewerReasoning: [],
  enforcementFiles: [ENF_FILE],
  reviewedFrom: fx.base,
  reviewedTo: fx.sha,
});

function govRegistry() {
  const r = createHandlerRegistry();
  const pass = () => z.object({}).passthrough();
  registerGovernanceHandlers(
    r,
    {
      guardrailsOffSchema: pass(), guardrailsOnSchema: pass(), guardrailsAbortSchema: pass(), guardrailsStatusSchema: pass(),
      phaseRepairSchema: pass(), archVerdictSchema: pass(), governorInitSchema: pass(), governorEndSchema: pass(),
    },
    {
      getDendronContext: vi.fn(), assertNotesDir: vi.fn(), notePathFromFilename: vi.fn(),
      commitDendronWriteResult: vi.fn(), reconcileActiveScopeOnInit: vi.fn(),
    },
  );
  return async (args) => {
    const res = await r.lookupHandler('rks_phase_repair')(args, Object.freeze({ tool: 'rks_phase_repair', args }));
    return JSON.parse(res.content[0].text);
  };
}
const repair = (id, extra = {}) => govRegistry()({ projectId: 'repair-fixture', storyId: id, ...extra });

const notePath = (root, id) => path.join(root, 'notes', `${id}.md`);
const archivedPath = (root, id) => notePath(root, id.replace(/^backlog\./, 'backlog.z_implemented.'));
const fmOf = (p) => parseFrontmatter(fs.readFileSync(p, 'utf8')).data;
/** Phase, HEAD and record bytes: what a refused repair must leave untouched. */
const snapshot = (root, id) => ({
  phase: fmOf(notePath(root, id)).phase,
  head: g(root, ['rev-parse', 'HEAD']).trim(),
  record: fs.readFileSync(recordAbs(root, id)).toString('base64'),
});

function findTool(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (!Array.isArray(node) && node.name === name && typeof node.description === 'string') return node;
  for (const v of Object.values(node)) {
    const found = findTool(v, name);
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------

describe('review record status reading', () => {
  it('reads no-status, suppressed_review and truncated_review records by their known status', () => {
    const root = tmpRoot('unreadable-record-read-');
    writeRecord(root, 'backlog.fix.no-status', { storyId: 'backlog.fix.no-status', reason: 'r' });
    writeRecord(root, 'backlog.fix.suppressed', { storyId: 'backlog.fix.suppressed', status: 'suppressed_review' });
    writeRecord(root, 'backlog.fix.truncated', { storyId: 'backlog.fix.truncated', status: 'truncated_review' });
    expect(autoPhase.readTruncatedReviewRecord(root, 'backlog.fix.no-status').status).toBe('truncated_review');
    expect(autoPhase.readTruncatedReviewRecord(root, 'backlog.fix.suppressed').status).toBe('suppressed_review');
    expect(autoPhase.readTruncatedReviewRecord(root, 'backlog.fix.truncated').status).toBe('truncated_review');
  });

  it('an unrecognised stored status reads as review_record_unreadable naming the status and the record file', () => {
    const root = tmpRoot('unreadable-record-bogus-');
    const id = 'backlog.fix.bogus';
    writeRecord(root, id, { storyId: id, status: 'bogus_status', enforcementFiles: [ENF_FILE] });
    const rec = autoPhase.readTruncatedReviewRecord(root, id);
    expect(rec.status).toBe('review_record_unreadable');
    expect(rec.error).toContain('bogus_status');
    expect(rec.recordFile).toBe(path.join('.rks', 'state', 'truncated-review', `${id}.json`));
  });

  it('invalid JSON and a storyId mismatch read as review_record_unreadable with recordFile', () => {
    const root = tmpRoot('unreadable-record-badjson-');
    writeRecordText(root, 'backlog.fix.bad-json', '{ not json');
    writeRecord(root, 'backlog.fix.mismatch', { storyId: 'backlog.fix.someone-else' });
    const bad = autoPhase.readTruncatedReviewRecord(root, 'backlog.fix.bad-json');
    const mismatch = autoPhase.readTruncatedReviewRecord(root, 'backlog.fix.mismatch');
    expect(bad.status).toBe('review_record_unreadable');
    expect(bad.recordFile).toBe(recordRel('backlog.fix.bad-json'));
    expect(mismatch.status).toBe('review_record_unreadable');
    expect(mismatch.recordFile).toBe(recordRel('backlog.fix.mismatch'));
  });
});

describe('phase repair with an unreadable review record', () => {
  it('unknown-status record listing enforcement files refuses with review_record_unreadable and changes nothing', async () => {
    const id = 'backlog.fix.unreadable-unknown';
    const fx = setupRepairRoot(id);
    writeRecord(fx.root, id, enforcementRecord(id, fx, 'suppressed_reveiw'));
    const before = snapshot(fx.root, id);
    const res = await repair(id);
    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe('review_record_unreadable');
    expect(res.recordFile).toBe(recordRel(id));
    expect(String(res.recordError)).toContain('suppressed_reveiw');
    expect(typeof res.error).toBe('string');
    expect(snapshot(fx.root, id)).toEqual(before);
  });

  it('invalid-JSON record refuses with review_record_unreadable', async () => {
    const id = 'backlog.fix.unreadable-json';
    const fx = setupRepairRoot(id);
    writeRecordText(fx.root, id, '{ not json');
    const before = snapshot(fx.root, id);
    const res = await repair(id);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe('review_record_unreadable');
    expect(res.recordFile).toBe(recordRel(id));
    expect(snapshot(fx.root, id)).toEqual(before);
  });
});

describe('phase repair without a record or with a truncated record', () => {
  it('no record file repairs with no extra input', async () => {
    const id = 'backlog.fix.no-record';
    const fx = setupRepairRoot(id);
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    expect(res.reviewRecord.status).toBe('no_review_record');
    expect(fs.existsSync(archivedPath(fx.root, id))).toBe(true);
  });

  it('truncated record with no stored status repairs with no extra input', async () => {
    const id = 'backlog.fix.truncated-record';
    const fx = setupRepairRoot(id);
    writeRecord(fx.root, id, {
      storyId: id,
      reason: 'ac_coverage_truncated_diff: fixture',
      unseenFiles: ['src/u.mjs'],
      partialFile: null,
      partialFileLastIncludedLine: null,
      partialFiles: [],
      originalChars: 300000,
      includedChars: 200000,
      reviewedFrom: fx.base,
      reviewedTo: fx.sha,
    });
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    expect(res.reviewRecord.status).toBe('truncated_review');
  });
});

describe('rks_phase_repair tool description', () => {
  it('states the review_record_unreadable refusal, and the golden pins the same text', () => {
    const golden = JSON.parse(readRepo('tests/integration/fixtures/mcp-surface.golden.json'));
    const tool = findTool(golden, 'rks_phase_repair');
    expect(tool).not.toBeNull();
    expect(tool.description).toContain("'review_record_unreadable'");
    expect(readRepo('packages/mcp-rks/src/server.mjs')).toContain(JSON.stringify(tool.description));
  });
});
