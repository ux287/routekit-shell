/**
 * backlog.fix.phase-repair-gate-exact-approval-and-unknown-record-status
 *
 * checkSuppressedRecordGate requires enforcementApproval.commit to equal the evidence commit
 * exactly: no prefix, no trimming. The rks_phase_repair description states the rule and the
 * golden fixture pins the same text.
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
  const r = tmpRoot('gate-exact-repair-');
  const remote = tmpRoot('gate-exact-remote-');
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

/** A suppressed record whose only failure is an honoured enforcement_modification finding. */
const enforcementRecord = (id, fx, status = autoPhase.REVIEW_RECORD_SUPPRESSED) => ({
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

const SHA = '0123456789abcdef0123456789abcdef01234567';
const gateRecord = { status: 'suppressed_review', enforcementFiles: [ENF_FILE], notCovered: [] };
const approve = (commit) =>
  autoPhase.checkSuppressedRecordGate(gateRecord, { enforcementApproval: { files: [ENF_FILE], commit }, evidenceCommit: SHA });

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

describe('enforcement approval commit is exact', () => {
  it('approval naming the full evidence sha advances', async () => {
    const id = 'backlog.fix.exact-full-sha';
    const fx = setupRepairRoot(id);
    writeRecord(fx.root, id, enforcementRecord(id, fx));
    const res = await repair(id, { enforcementApproval: { files: [ENF_FILE], commit: fx.sha } });
    expect(res.repaired).toBe(true);
    expect(res.to).toBe('integrated');
    expect(fmOf(archivedPath(fx.root, id)).enforcement_approval_commit).toBe(fx.sha);
  });

  it('approval naming a 7-character prefix of the evidence sha is refused and changes nothing', async () => {
    const id = 'backlog.fix.exact-prefix';
    const fx = setupRepairRoot(id);
    writeRecord(fx.root, id, enforcementRecord(id, fx));
    const before = snapshot(fx.root, id);
    const prefix = fx.sha.slice(0, 7);
    const res = await repair(id, { enforcementApproval: { files: [ENF_FILE], commit: prefix } });
    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe('enforcement_approval_required');
    expect(res.approvalProblems.join('\n')).toContain(`'${prefix}'`);
    expect(snapshot(fx.root, id)).toEqual(before);
    expect(before.phase).toBe('arch-approved');
  });

  it('approval sha with surrounding whitespace is refused by the gate', () => {
    expect(approve(SHA).ok).toBe(true);
    const refused = [` ${SHA}`, `${SHA} `, ` ${SHA}\n`, SHA.slice(0, 39), SHA.slice(0, 7)].map((c) => approve(c));
    expect(refused.map((r) => r.ok)).toEqual([false, false, false, false, false]);
    expect(refused.map((r) => r.refusal.reason)).toEqual(Array(5).fill('enforcement_approval_required'));
  });

  it('gate source and docstring carry no prefix allowance', () => {
    const src = readRepo('packages/mcp-rks/src/workflow/auto-phase.mjs');
    const fnIdx = src.indexOf('export function checkSuppressedRecordGate(');
    expect(fnIdx).toBeGreaterThan(-1);
    const docIdx = src.lastIndexOf('/**', fnIdx);
    const nextExport = src.indexOf('\nexport ', fnIdx + 1);
    const gate = src.slice(docIdx, nextExport === -1 ? src.length : nextExport);
    expect(gate).toContain('enforcementApproval.commit');
    expect(gate).not.toContain('startsWith(c)');
    expect(gate).not.toMatch(/prefix of at/);
    expect(gate).not.toMatch(/at least 7 characters/);
  });
});

describe('rks_phase_repair tool description', () => {
  it('states the exact-commit rule, and the golden pins the same text', () => {
    const golden = JSON.parse(readRepo('tests/integration/fixtures/mcp-surface.golden.json'));
    const tool = findTool(golden, 'rks_phase_repair');
    expect(tool).not.toBeNull();
    expect(tool.description).toContain('must equal the evidence commit exactly');
    expect(readRepo('packages/mcp-rks/src/server.mjs')).toContain(JSON.stringify(tool.description));
  });
});
