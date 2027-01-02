/**
 * backlog.feat.suppression-review-record-all-reasons
 *
 * Every suppressed off-rail phase advance leaves a review record (not only a truncated one), and
 * rks_phase_repair responds by what the record holds: a reviewer that could not judge needs
 * nothing, an uncovered criterion needs a per-criterion disposition, and an enforcement-file
 * change needs the user's explicit approval bound to those files and the evidence commit.
 *
 * Harness copied from tests/unit/phase-repair-unreviewed-record.test.mjs: the reviewer model is
 * mocked through h.chat; git calls whose cwd is h.reviewRoot serve a fixture diff, every other
 * git call reaches the real git; repair fixtures are real repositories with a bare remote, and
 * every git spawn passes an explicit timeout. The collector subpath is mocked with a local emit
 * spy; the telemetry case escapes the global mock with vi.importActual to assert the emit route
 * is a real export.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const GIT_TIMEOUT_MS = 120_000;

const h = vi.hoisted(() => ({
  chat: vi.fn(),
  emit: vi.fn(),
  failNoteWrite: false,
  reviewRoot: null,
  reviewDiff: '',
  reviewNames: '',
  repairRoot: null,
  integrationBranch: 'staging',
}));

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', () => ({
  loadEnv: vi.fn(() => ({ anthropicKey: 'test-key-not-a-real-credential' })),
  createAnthropicClient: vi.fn(() => ({ stub: true })),
  callAnthropicChat: (...args) => h.chat(...args),
  DEFAULT_LLM_TIMEOUT_MS: 30_000,
}));
vi.mock('../../packages/mcp-rks/src/server/project.mjs', async (io) => ({
  ...(await io()),
  loadContext: vi.fn(async (projectId) => ({
    record: { id: projectId, root: projectId === 'review-fixture' ? h.reviewRoot : h.repairRoot },
    projectJson: {},
  })),
  getBranchConfig: vi.fn(() => ({ integration: h.integrationBranch })),
}));
vi.mock('@routekit/rag', () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));
// backlog.feat.phase-repair-enforcement-approval-signed: the trust anchor is globalThis.__rksPhaseTestAnchor while a
// test has set it, and the real loader otherwise.
vi.mock('../../packages/mcp-rks/src/shared/guard-approval-verify.mjs', async (io) => {
  const real = await io();
  return {
    ...real,
    loadTrustAnchor: () => {
      // An Error stands for a trust anchor that cannot be loaded (phase_approval_unverifiable).
      if (globalThis.__rksPhaseTestAnchor instanceof Error) throw globalThis.__rksPhaseTestAnchor;
      return Array.isArray(globalThis.__rksPhaseTestAnchor) ? globalThis.__rksPhaseTestAnchor : real.loadTrustAnchor();
    },
  };
});
const fakeOrReal = (actual) => (cmd, args = [], opts = {}) => {
  if (h.reviewRoot && opts && opts.cwd === h.reviewRoot && cmd === 'git') {
    if (args[0] === 'log') return { stdout: '', stderr: '', status: 0 };
    if (args.includes('--name-only')) return { stdout: h.reviewNames, stderr: '', status: 0 };
    return { stdout: h.reviewDiff, stderr: '', status: 0 };
  }
  return actual.spawnSync(cmd, args, opts);
};
vi.mock('child_process', async (io) => {
  const actual = await io();
  return { ...actual, spawnSync: fakeOrReal(actual), default: { ...actual, spawnSync: fakeOrReal(actual) } };
});
vi.mock('node:child_process', async (io) => {
  const actual = await io();
  return { ...actual, spawnSync: fakeOrReal(actual), default: { ...actual, spawnSync: fakeOrReal(actual) } };
});
vi.mock('../../packages/mcp-rks/src/dendron.mjs', async (io) => {
  const real = await io();
  return {
    ...real,
    writeNoteRaw: (...args) => {
      if (h.failNoteWrite) throw new Error('simulated frontmatter write failure');
      return real.writeNoteRaw(...args);
    },
  };
});
vi.mock('@routekit/telemetry/collector', () => ({
  getTelemetryCollector: () => ({ emit: h.emit }),
  TelemetryCollector: vi.fn(),
  resetTelemetryCollector: vi.fn(),
}));

const { execFileSync } = await import('node:child_process');
const audit = await import('../../packages/mcp-rks/src/server/guardrails-audit.mjs');
const autoPhase = await import('../../packages/mcp-rks/src/workflow/auto-phase.mjs');
const { createHandlerRegistry } = await import('../../packages/mcp-rks/src/server/handlers/registry.mjs');
const { registerGovernanceHandlers } = await import('../../packages/mcp-rks/src/server/handlers/governance.mjs');
const { parseFrontmatter } = await import('../../packages/mcp-rks/src/dendron.mjs');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AUDIT_SRC = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/guardrails-audit.mjs'), 'utf8');
const GUARDRAILS_ON = AUDIT_SRC.slice(AUDIT_SRC.indexOf('export async function guardrailsOn('));

const roots = [];
const tmpRoot = (prefix) => {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(r);
  return r;
};
afterEach(() => {
  h.chat.mockReset();
  h.emit.mockReset();
  h.reviewRoot = null;
  h.failNoteWrite = false;
  h.integrationBranch = 'staging';
  while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

const reviewStep = (acCoverage, findings = []) => ({
  step: 'review',
  ok: true,
  verdict: 'pass',
  findings,
  findingCount: findings.length,
  acCoverage: { assessed: true, covered: [], notCovered: [], uncertain: [], ...acCoverage },
});
const TRICKY = 'AC9: handles "quoted" `code` and {braces}';
const recordPath = (root, id) => path.join(root, autoPhase.TRUNCATED_REVIEW_STATE_DIR, `${id}.json`);
const readRecord = (root, id) => JSON.parse(fs.readFileSync(recordPath(root, id), 'utf8'));

// ---------------------------------------------------------------------------------------------
// Repair fixtures (real git, bare remote, explicit timeouts)
// ---------------------------------------------------------------------------------------------

const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });

/** Story note committed; a `Story:` trailer commit changing an enforcement file AND another file. */
function setupRepairRoot(id) {
  const r = tmpRoot('supp-rec-repair-');
  const remote = tmpRoot('supp-rec-remote-');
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
  fs.writeFileSync(path.join(r, '.routekit', 'hooks', 'x.mjs'), '// hook changed\n');
  fs.mkdirSync(path.join(r, 'src'), { recursive: true });
  fs.writeFileSync(path.join(r, 'src', 'other.mjs'), '// other work\n');
  g(r, ['add', '-A']);
  g(r, ['commit', '-m', `feat(off-rail): work\n\nSession: abc\nStory: ${id}`]);
  const sha = g(r, ['rev-parse', 'HEAD']).trim();
  g(r, ['push', '-u', 'origin', 'staging']);
  h.repairRoot = r;
  return { root: r, base, sha };
}

const notePath = (root, id) => path.join(root, 'notes', `${id}.md`);
const archivedPath = (root, id) => notePath(root, id.replace(/^backlog\./, 'backlog.z_implemented.'));
const fmOf = (p) => parseFrontmatter(fs.readFileSync(p, 'utf8')).data;
const phaseOf = (root, id) => fmOf(notePath(root, id)).phase;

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

/** Persist a non-truncated record for `id`, the way guardrailsOn's suppressed branch writes it. */
function persistSuppressed(root, id, coverage, findings = [], range = {}) {
  const step = reviewStep(coverage, findings);
  const suppression = audit.resolvePhaseAdvanceSuppression(step);
  const w = audit.writeSuppressionReviewRecord(root, id, suppression, step, { reviewedFrom: 'fromsha', reviewedTo: 'tosha', ...range });
  expect(w.ok).toBe(true);
  return { suppression, record: readRecord(root, id) };
}

const SEC_FINDING = { severity: 'block', category: 'security_issue', file: 'src/s.mjs', message: 'secret logged' };
const ENF_FINDING = { severity: 'block', category: 'enforcement_modification', file: '.routekit/hooks/x.mjs', message: 'hook changed' };

// backlog.feat.phase-repair-enforcement-approval-signed: software sk-ssh-ed25519 signatures, as in
// tests/integration/guard-approval-forgery.test.mjs. Only a phase approval signed by an anchor key releases the hold.
const nodeCrypto = await import('node:crypto');
const { phaseApprovalMessage, sha256Hex } = await import('../../packages/mcp-rks/src/shared/phase-repair-approval.mjs');
function sshStr(value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}
function makeSkKey(application = 'ssh:routekit-guard') {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { blob: Buffer.concat([sshStr('sk-ssh-ed25519@openssh.com'), sshStr(raw), sshStr(application)]), privateKey, application };
}
function skSign(k, message, { flags = 0x05, namespace = 'routekit-guard-approval' } = {}) {
  const digest = nodeCrypto.createHash('sha512').update(Buffer.from(message, 'utf8')).digest();
  const signed = Buffer.concat([Buffer.from('SSHSIG'), sshStr(namespace), sshStr(''), sshStr('sha512'), sshStr(digest)]);
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(1);
  const toSign = Buffer.concat([
    nodeCrypto.createHash('sha256').update(Buffer.from(k.application, 'latin1')).digest(),
    Buffer.from([flags]),
    counter,
    nodeCrypto.createHash('sha256').update(signed).digest(),
  ]);
  const sig = nodeCrypto.sign(null, toSign, k.privateKey);
  const sigBlob = Buffer.concat([sshStr('sk-ssh-ed25519@openssh.com'), sshStr(sig), Buffer.from([flags]), counter]);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(1);
  const blob = Buffer.concat([Buffer.from('SSHSIG'), version, sshStr(k.blob), sshStr(namespace), sshStr(''), sshStr('sha512'), sshStr(sigBlob)]);
  return `-----BEGIN SSH SIGNATURE-----\n${blob.toString('base64').match(/.{1,76}/g).join('\n')}\n-----END SSH SIGNATURE-----\n`;
}
const fingerprintOf = (k) => `SHA256:${nodeCrypto.createHash('sha256').update(k.blob).digest('base64').replace(/=+$/, '')}`;
const ENROLLED = makeSkKey();
const FORGER = makeSkKey();
/** Store a phase approval for id over [path, text] pairs, signed by key, and put ENROLLED in the test anchor. */
function writePhaseApproval(root, id, pairs, key = ENROLLED) {
  const message = phaseApprovalMessage({ storyId: id, files: pairs.map(([p, text]) => ({ path: p, sha256: sha256Hex(Buffer.from(text)) })) });
  const dir = path.join(root, '.rks', 'state', 'phase-approvals');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ version: 1, storyId: id, message, signature: skSign(key, message) }));
  globalThis.__rksPhaseTestAnchor = [ENROLLED.blob];
}
afterEach(() => {
  delete globalThis.__rksPhaseTestAnchor;
});

// ---------------------------------------------------------------------------------------------

describe('suppression review record for every reason', () => {
  it('ac_not_covered writes a non-truncated record with reason and notCovered text', () => {
    const root = tmpRoot('supp-rec-nc-');
    const step = reviewStep({ notCovered: ['AC1 does a thing'] });
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    const { record: rec } = audit.writeSuppressionReviewRecord(root, 'backlog.fix.x', suppression, step);
    expect(rec.status).not.toBe(autoPhase.REVIEW_RECORD_TRUNCATED);
    expect(rec.status).toBe(autoPhase.REVIEW_RECORD_SUPPRESSED);
    expect(rec.reason).toBe(suppression.reason);
    expect(rec.reason).toMatch(/\bac_not_covered\b/);
    expect(rec.notCovered).toEqual(['AC1 does a thing']);
    expect(readRecord(root, 'backlog.fix.x')).toEqual(rec);
  });
  it('ac_coverage_uncertain writes a record with reason and uncertain text', () => {
    const root = tmpRoot('supp-rec-unc-');
    const step = reviewStep({ uncertain: ['AC2 maybe'] });
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    const { record: rec } = audit.writeSuppressionReviewRecord(root, 'backlog.fix.x', suppression, step);
    expect(rec.reason).toBe(suppression.reason);
    expect(rec.reason).toMatch(/\bac_coverage_uncertain\b/);
    expect(rec.uncertain).toEqual(['AC2 maybe']);
  });
  it('ac_coverage_not_assessed writes a record with the reason', () => {
    const root = tmpRoot('supp-rec-na-');
    const suppression = audit.resolvePhaseAdvanceSuppression(undefined);
    const w = audit.writeSuppressionReviewRecord(root, 'backlog.fix.x', suppression, undefined);
    expect(w.ok).toBe(true);
    expect(w.record.reason).toBe(suppression.reason);
    expect(readRecord(root, 'backlog.fix.x').reason).toMatch(/\bac_coverage_not_assessed\b/);
  });
  it('block_severity_finding writes a record with category, file and message of each block finding', () => {
    const root = tmpRoot('supp-rec-block-');
    const findings = [{ severity: 'block', category: 'ac_coverage', file: 'src/a.mjs', message: 'AC3 missing' }];
    const step = reviewStep({}, findings);
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    expect(suppression.reason).toMatch(/\bblock_severity_finding\b/);
    const { record: rec } = audit.writeSuppressionReviewRecord(root, 'backlog.fix.x', suppression, step);
    expect(rec.findings).toEqual([{ category: 'ac_coverage', file: 'src/a.mjs', message: 'AC3 missing' }]);
  });
  it('guardrails_on response names the written record for a non-truncated suppression', () => {
    // The suppressed branch assigns the writer's named result to the response.
    expect(GUARDRAILS_ON).toContain('response.suppressionReviewRecord = writeSuppressionReviewRecordForGate(projectRoot, activeSession.problemId, advanceSuppression, gateBeta, {');
    const root = tmpRoot('supp-rec-resp-');
    const step = reviewStep({ notCovered: ['AC1 does a thing'] });
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    const named = audit.writeSuppressionReviewRecordForGate(root, 'backlog.fix.x', suppression, { steps: [step] }, { reviewedFrom: 'a', reviewedTo: 'b' });
    expect(named.ok).toBe(true);
    expect(named.status).toBe(autoPhase.REVIEW_RECORD_SUPPRESSED);
    expect('record' in named).toBe(false);
    expect(fs.existsSync(path.join(root, named.path))).toBe(true);
    expect(named.path).toBe(path.join(autoPhase.TRUNCATED_REVIEW_STATE_DIR, 'backlog.fix.x.json'));
  });
  it('gate-beta clear does not delete the record written for the same suppressed run', () => {
    // In guardrailsOn the clear runs right after gate beta returns; the write runs later, in the
    // suppressed-advance branch.
    const clearIdx = GUARDRAILS_ON.indexOf('clearTruncatedReviewRecordAfterGateBeta(projectRoot, activeSession.problemId, gateBeta);');
    const writeIdx = GUARDRAILS_ON.indexOf('writeSuppressionReviewRecordForGate(projectRoot');
    expect(clearIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(clearIdx);

    const root = tmpRoot('supp-rec-order-');
    const step = reviewStep({ uncertain: ['AC2 does another'] });
    const gateBeta = { steps: [step] };
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    audit.clearTruncatedReviewRecordAfterGateBeta(root, 'backlog.fix.x', gateBeta);
    audit.writeSuppressionReviewRecordForGate(root, 'backlog.fix.x', suppression, gateBeta, {});
    expect(fs.existsSync(recordPath(root, 'backlog.fix.x'))).toBe(true);
    expect(readRecord(root, 'backlog.fix.x').uncertain).toEqual(['AC2 does another']);
  });
  it('truncated suppression record keeps its path, status and field set', () => {
    const root = tmpRoot('supp-rec-trunc-');
    const step = {
      ...reviewStep({ assessable: false, covered: ['AC1 does a thing'] }),
      diffTruncation: { truncated: true, unseenFiles: ['src/u.mjs'], partialFile: { file: 'src/p.mjs', lastIncludedLine: 9 }, originalChars: 300000, includedChars: 200000 },
    };
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    expect(suppression.reason).toMatch(/\bac_coverage_truncated_diff\b/);
    const w = audit.writeTruncatedReviewRecord(root, 'backlog.fix.x', suppression, { reviewedFrom: 'a', reviewedTo: 'b' });
    expect(w.path).toBe(path.join(autoPhase.TRUNCATED_REVIEW_STATE_DIR, 'backlog.fix.x.json'));
    const raw = readRecord(root, 'backlog.fix.x');
    expect(Object.keys(raw)).toEqual([
      'storyId', 'reason', 'unseenFiles', 'partialFile', 'partialFileLastIncludedLine', 'partialFiles',
      'originalChars', 'includedChars', 'reviewedFrom', 'reviewedTo',
    ]);
    expect(autoPhase.readTruncatedReviewRecord(root, 'backlog.fix.x').status).toBe(autoPhase.REVIEW_RECORD_TRUNCATED);
  });
});

describe('phase repair with a non-truncated record', () => {
  /** notCovered AC1 (with a disposition), uncertain AC2, and an honoured security_issue finding. */
  async function repairMixed(id, extra = {}) {
    const { root, sha } = setupRepairRoot(id);
    const { record } = persistSuppressed(root, id, { notCovered: ['AC1 does a thing'], uncertain: ['AC2 maybe'] }, [SEC_FINDING]);
    const res = await repair(id, {
      dispositions: [{ criterion: 'AC1 does a thing', kind: 'accepted_gap', reference: 'covered by manual check' }],
      ...extra,
    });
    return { root, sha, record, res };
  }

  it('returns the record reason, criteria and findings', async () => {
    const { res, record } = await repairMixed('backlog.fix.nt-returns');
    expect(res.repaired).toBe(true);
    expect(res.reviewRecord.status).toBe('suppressed_review');
    expect(res.reviewRecord.reason).toBe(record.reason);
    expect(res.reviewRecord.notCovered).toEqual(['AC1 does a thing']);
    expect(res.reviewRecord.uncertain).toEqual(['AC2 maybe']);
    expect(res.reviewRecord.findings).toEqual([{ category: 'security_issue', file: 'src/s.mjs', message: 'secret logged' }]);
  });
  it('writes review_suppression_reason and criteria/findings fields onto the archived note', async () => {
    const id = 'backlog.fix.nt-frontmatter';
    const { root, record, res } = await repairMixed(id);
    expect(res.reviewRecordWrite.ok).toBe(true);
    const fm = fmOf(archivedPath(root, id));
    expect(fm.review_suppression_reason).toBe(record.reason);
    expect(fm.review_not_covered).toEqual(['AC1 does a thing']);
    expect(fm.review_uncertain).toEqual(['AC2 maybe']);
    expect(fm.review_block_findings).toEqual(['security_issue | src/s.mjs | secret logged']);
  });
  it('commit body names the actual reason, not a truncated diff', async () => {
    const id = 'backlog.fix.nt-commit';
    const { root, record, res } = await repairMixed(id);
    expect(res.note.ok).toBe(true);
    const message = g(root, ['log', '-1', '--format=%B', 'staging']);
    expect(message.split('\n')[0]).toBe(`chore(story): advance ${id} to integrated (rks_phase_repair)`);
    expect(message).toContain(`Suppression reason: ${record.reason}`);
    expect(message).not.toContain('diff was truncated');
  });
  it('telemetry reports the record status', async () => {
    const realCollector = await vi.importActual('@routekit/telemetry/collector');
    expect(typeof realCollector.getTelemetryCollector).toBe('function');
    await repairMixed('backlog.fix.nt-telemetry');
    const events = h.emit.mock.calls.filter((c) => c[0] === 'phase.repair.review_record');
    expect(events).toHaveLength(1);
    expect(events[0][2].reviewRecord).toBe('suppressed_review');
    expect(events[0][2].reviewRecord).not.toBe('no_review_record');
  });
  it('successful repair deletes the record file', async () => {
    const id = 'backlog.fix.nt-deletes';
    const { root, res } = await repairMixed(id);
    expect(res.reviewRecordCleared.deleted).toBe(true);
    expect(fs.existsSync(recordPath(root, id))).toBe(false);
  });
  it('failed note write leaves the record file byte-identical', async () => {
    const id = 'backlog.fix.nt-write-fails';
    const { root } = setupRepairRoot(id);
    persistSuppressed(root, id, { uncertain: ['AC2 maybe'] });
    const before = fs.readFileSync(recordPath(root, id));
    h.failNoteWrite = true;
    const res = await repair(id);
    h.failNoteWrite = false;
    expect(res.repaired).toBe(true);
    expect(res.reviewRecordWrite.ok).toBe(false);
    expect('reviewRecordCleared' in res).toBe(false);
    expect(fs.readFileSync(recordPath(root, id)).equals(before)).toBe(true);
  });
  it('tricky criterion text round-trips through frontmatter', async () => {
    const id = 'backlog.fix.nt-tricky';
    const { root } = setupRepairRoot(id);
    persistSuppressed(root, id, { uncertain: [TRICKY] }, []);
    const res = await repair(id);
    expect(res.reviewRecordWrite.ok).toBe(true);
    const fm = fmOf(archivedPath(root, id));
    expect(fm.review_uncertain).toEqual([TRICKY]);
    expect(fm.id).toBe(id.replace(/^backlog\./, 'backlog.z_implemented.'));
  });
});

describe('non-truncated record content', () => {
  it('records reviewedFrom and reviewedTo from the session head and ship commits', () => {
    const root = tmpRoot('supp-rec-range-');
    const step = reviewStep({ notCovered: ['AC1 does a thing'] });
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    const { record: rec } = audit.writeSuppressionReviewRecord(root, 'backlog.fix.x', suppression, step, { reviewedFrom: 'abc1234', reviewedTo: 'def5678' });
    expect(rec.reviewedFrom).toBe('abc1234');
    expect(rec.reviewedTo).toBe('def5678');
  });
  it('records ac_coverage findings at any severity as reviewer reasoning', () => {
    const root = tmpRoot('supp-rec-reason-');
    const findings = [
      { severity: 'block', category: 'ac_coverage', file: 'src/a.mjs', message: 'AC3 missing' },
      { severity: 'warn', category: 'ac_coverage', file: 'src/b.mjs', message: 'AC4 thin' },
      { severity: 'warn', category: 'anti_patterns', file: 'src/c.mjs', message: 'unrelated' },
    ];
    const step = reviewStep({}, findings);
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    const { record: rec } = audit.writeSuppressionReviewRecord(root, 'backlog.fix.x', suppression, step, { reviewedFrom: 'abc1234', reviewedTo: 'def5678' });
    expect(rec.reviewerReasoning).toEqual([
      { category: 'ac_coverage', file: 'src/a.mjs', message: 'AC3 missing' },
      { category: 'ac_coverage', file: 'src/b.mjs', message: 'AC4 thin' },
    ]);
  });
  it('lists the file of every honoured enforcement_modification finding', () => {
    const root = tmpRoot('supp-rec-enf-');
    const findings = [ENF_FINDING, SEC_FINDING];
    const step = reviewStep({}, findings);
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    const { record: rec } = audit.writeSuppressionReviewRecord(root, 'backlog.fix.x', suppression, step, { reviewedFrom: 'abc1234', reviewedTo: 'def5678' });
    expect(rec.enforcementFiles).toEqual(['.routekit/hooks/x.mjs']);
  });
});

describe('phase repair dispositions for uncovered criteria', () => {
  const NC = ['AC1 does a thing', TRICKY];
  function setupNotCovered(id) {
    const fx = setupRepairRoot(id);
    persistSuppressed(fx.root, id, { notCovered: NC }, [
      { severity: 'warn', category: 'ac_coverage', file: 'src/a.mjs', message: 'AC1 has no test' },
    ]);
    fs.writeFileSync(path.join(fx.root, 'notes', 'backlog.feat.follow-up.md'), '---\nid: "backlog.feat.follow-up"\n---\n\nbody\n');
    return fx;
  }
  const valid = () => [
    { criterion: 'AC1 does a thing', kind: 'covered_elsewhere', reference: 'tests/unit/a.test.mjs' },
    { criterion: TRICKY, kind: 'deferred', reference: 'backlog.feat.follow-up' },
  ];

  it('no dispositions refuses and lists criteria, reasoning and the three dispositions', async () => {
    const id = 'backlog.fix.disp-none';
    setupNotCovered(id);
    const res = await repair(id);
    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe('dispositions_required');
    expect(res.uncoveredCriteria).toEqual(NC);
    expect(res.reviewerReasoning).toEqual([{ category: 'ac_coverage', file: 'src/a.mjs', message: 'AC1 has no test' }]);
    expect(res.acceptedDispositions).toEqual(['covered_elsewhere', 'deferred', 'accepted_gap']);
  });
  it('refused repair leaves phase, HEAD and record unchanged', async () => {
    const id = 'backlog.fix.disp-unchanged';
    const { root } = setupNotCovered(id);
    const head = g(root, ['rev-parse', 'HEAD']).trim();
    const before = fs.readFileSync(recordPath(root, id));
    const res = await repair(id);
    expect(res.repaired).toBe(false);
    expect(phaseOf(root, id)).toBe('arch-approved');
    expect(g(root, ['rev-parse', 'HEAD']).trim()).toBe(head);
    expect(fs.readFileSync(recordPath(root, id)).equals(before)).toBe(true);
  });
  it('valid dispositions advance and are recorded in frontmatter and commit body', async () => {
    const id = 'backlog.fix.disp-valid';
    const { root } = setupNotCovered(id);
    const res = await repair(id, { dispositions: valid() });
    expect(res.repaired).toBe(true);
    expect(res.to).toBe('integrated');
    const fm = fmOf(archivedPath(root, id));
    expect(fm.review_disposition_kinds).toEqual(['covered_elsewhere', 'deferred']);
    expect(fm.review_disposition_criteria).toEqual(['AC1 does a thing', TRICKY]);
    expect(fm.review_disposition_references).toEqual(['tests/unit/a.test.mjs', 'backlog.feat.follow-up']);
    const message = g(root, ['log', '-1', '--format=%B', 'staging']);
    expect(message).toContain('covered_elsewhere: AC1 does a thing -> tests/unit/a.test.mjs');
    expect(message).toContain(`deferred: ${TRICKY} -> backlog.feat.follow-up`);
  });
  it('pipe-bearing criterion and accepted_gap reason round-trip byte-identical through the disposition arrays', async () => {
    const id = 'backlog.fix.disp-pipes';
    const PIPE_CRIT = 'AC9: a | b "q" `c` {d}';
    const PIPE_REASON = 'gap | reason | kept whole';
    const { root } = setupRepairRoot(id);
    persistSuppressed(root, id, { notCovered: [PIPE_CRIT] }, []);
    const res = await repair(id, { dispositions: [{ criterion: PIPE_CRIT, kind: 'accepted_gap', reference: PIPE_REASON }] });
    expect(res.repaired).toBe(true);
    const fm = fmOf(archivedPath(root, id));
    expect(fm.review_disposition_kinds).toEqual(['accepted_gap']);
    expect(fm.review_disposition_criteria).toEqual([PIPE_CRIT]);
    expect(fm.review_disposition_references).toEqual([PIPE_REASON]);
  });
  it('archived note has no review_dispositions key and governance.mjs writes none', async () => {
    const id = 'backlog.fix.disp-no-legacy-key';
    const { root } = setupNotCovered(id);
    const res = await repair(id, { dispositions: valid() });
    expect(res.repaired).toBe(true);
    const fm = fmOf(archivedPath(root, id));
    expect('review_dispositions' in fm).toBe(false);
    expect(fm.review_disposition_kinds).toEqual(['covered_elsewhere', 'deferred']);
    const src = fs.readFileSync(path.join(REPO_ROOT, 'packages/mcp-rks/src/server/handlers/governance.mjs'), 'utf8');
    expect(src).not.toContain('review_dispositions:');
    expect(src).toContain('review_disposition_kinds');
  });
  it('covered_elsewhere with an empty citation is refused', async () => {
    const id = 'backlog.fix.disp-empty-cite';
    setupNotCovered(id);
    const d = valid();
    d[0].reference = '  ';
    const res = await repair(id, { dispositions: d });
    expect(res.reason).toBe('dispositions_required');
    expect(res.invalidDispositions).toEqual([{ criterion: 'AC1 does a thing', kind: 'covered_elsewhere', problem: 'covered_elsewhere_needs_citation' }]);
  });
  it('deferred naming a missing story note is refused', async () => {
    const id = 'backlog.fix.disp-missing-note';
    setupNotCovered(id);
    const d = valid();
    d[1].reference = 'backlog.feat.no-such-story';
    const res = await repair(id, { dispositions: d });
    expect(res.reason).toBe('dispositions_required');
    expect(res.invalidDispositions).toEqual([{ criterion: TRICKY, kind: 'deferred', problem: 'deferred_story_note_not_found' }]);
  });
  it('accepted_gap with an empty reason is refused', async () => {
    const id = 'backlog.fix.disp-empty-gap';
    setupNotCovered(id);
    const d = valid();
    d[0] = { criterion: 'AC1 does a thing', kind: 'accepted_gap', reference: '' };
    const res = await repair(id, { dispositions: d });
    expect(res.reason).toBe('dispositions_required');
    expect(res.invalidDispositions).toEqual([{ criterion: 'AC1 does a thing', kind: 'accepted_gap', problem: 'accepted_gap_needs_reason' }]);
  });
  it('missing and unknown-criterion dispositions are both named', async () => {
    const id = 'backlog.fix.disp-missing-unknown';
    setupNotCovered(id);
    const res = await repair(id, {
      dispositions: [
        { criterion: 'AC1 does a thing', kind: 'covered_elsewhere', reference: 'commit abc1234' },
        { criterion: 'AC7 not in the record', kind: 'accepted_gap', reference: 'fine' },
      ],
    });
    expect(res.reason).toBe('dispositions_required');
    expect(res.missingDispositions).toEqual([TRICKY]);
    expect(res.invalidDispositions).toEqual([{ criterion: 'AC7 not in the record', kind: 'accepted_gap', problem: 'criterion_not_in_record' }]);
  });
});

describe('phase repair enforcement approval', () => {
  /** An enforcement-only record whose reviewed range is the real fixture range. */
  function setupEnforcement(id) {
    const fx = setupRepairRoot(id);
    persistSuppressed(fx.root, id, { covered: ['AC1 does a thing'] }, [ENF_FINDING], { reviewedFrom: fx.base, reviewedTo: fx.sha });
    return fx;
  }

  it('no approval refuses and returns files, evidence commit and enforcement-only diff', async () => {
    const id = 'backlog.fix.enf-none';
    const { sha } = setupEnforcement(id);
    const res = await repair(id);
    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe('enforcement_approval_required');
    expect(res.enforcementFiles).toEqual(['.routekit/hooks/x.mjs']);
    expect(res.evidenceCommit).toBe(sha);
    expect(res.enforcementDiff.ok).toBe(true);
    expect(res.enforcementDiff.diff).toContain('.routekit/hooks/x.mjs');
    expect(res.enforcementDiff.diff).toContain('+// hook changed');
    expect(res.enforcementDiff.diff).not.toContain('src/other.mjs');
  });
  it('refused repair leaves phase, HEAD and record unchanged', async () => {
    const id = 'backlog.fix.enf-unchanged';
    const { root } = setupEnforcement(id);
    const head = g(root, ['rev-parse', 'HEAD']).trim();
    const before = fs.readFileSync(recordPath(root, id));
    const res = await repair(id);
    expect(res.repaired).toBe(false);
    expect(phaseOf(root, id)).toBe('arch-approved');
    expect(g(root, ['rev-parse', 'HEAD']).trim()).toBe(head);
    expect(fs.readFileSync(recordPath(root, id)).equals(before)).toBe(true);
  });
  it('a signed approval over the shipped bytes advances and records the signing key', async () => {
    const id = 'backlog.fix.enf-approved';
    const { root, sha } = setupEnforcement(id);
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// hook changed\n']]);
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    const fm = fmOf(archivedPath(root, id));
    expect(fm.enforcement_approval_files).toEqual(['.routekit/hooks/x.mjs']);
    expect(fm.enforcement_approval_commit).toBe(sha);
    expect(fm.enforcement_approval_by).toContain(fingerprintOf(ENROLLED));
    expect(fm.enforcement_approval_by).not.toMatch(/^user\b|self-reported/);
    expect('review_suppression_reason' in fm).toBe(false);
    const message = g(root, ['log', '-1', '--format=%B', 'staging']);
    expect(message).toContain(`The user approved an enforcement change to .routekit/hooks/x.mjs at commit ${sha}`);
    expect(message).toContain(fingerprintOf(ENROLLED));
    expect(message).not.toContain('self-reported');
  });
  // backlog.fix.phase-repair-approval-signer-passes-secret-scan AC1: no secret keyword sits in front of the
  // signer fingerprint on the enforcement_approval_by line, the line the pre-commit secret scan reads.
  it('the enforcement_approval_by line puts no secret keyword in front of the signer fingerprint', async () => {
    const id = 'backlog.fix.enf-signer-line';
    const { root } = setupEnforcement(id);
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// hook changed\n']]);
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    const fp = fingerprintOf(ENROLLED);
    const lines = fs.readFileSync(archivedPath(root, id), 'utf8').split('\n').filter((l) => l.startsWith('enforcement_approval_by:'));
    expect(lines).toHaveLength(1);
    const at = lines[0].indexOf(fp);
    expect(at).toBeGreaterThan(-1);
    expect(lines[0].slice(0, at)).not.toMatch(/key|token|secret|auth|api|password|credential/i);
  });
  // backlog.fix.phase-repair-approval-signer-passes-secret-scan AC3: the body keeps the verified-signature
  // phrase and carries the fingerprint on its own Approval signer line, with no key in front of it.
  it('the repair commit body keeps verified security-key signature and puts the signer fingerprint on its own Approval signer line', async () => {
    const id = 'backlog.fix.enf-signer-body';
    const { root } = setupEnforcement(id);
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// hook changed\n']]);
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    const fp = fingerprintOf(ENROLLED);
    const message = g(root, ['log', '-1', '--format=%B', 'staging']);
    expect(message).toContain('verified security-key signature');
    const lines = message.split('\n');
    expect(lines.filter((l) => l.startsWith('Approval signer: '))).toEqual([`Approval signer: ${fp}`]);
    const prefixes = lines.filter((l) => l.includes(fp)).map((l) => l.slice(0, l.indexOf(fp)));
    expect(prefixes.length).toBeGreaterThan(0);
    expect(prefixes.filter((p) => /key/i.test(p))).toEqual([]);
  });
  it('approval emits its own telemetry naming the key and no review_record event when it was the only failure', async () => {
    const id = 'backlog.fix.enf-telemetry';
    const { root } = setupEnforcement(id);
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// hook changed\n']]);
    await repair(id);
    const names = h.emit.mock.calls.map((c) => c[0]);
    expect(names).toContain('phase.repair.enforcement_approval');
    expect(names).not.toContain('phase.repair.review_record');
    const approval = h.emit.mock.calls.find((c) => c[0] === 'phase.repair.enforcement_approval');
    expect(approval[2].files).toEqual(['.routekit/hooks/x.mjs']);
    expect(approval[2].approvedBy).toBe(fingerprintOf(ENROLLED));
    expect(approval[2].signature).toBe('verified');
    expect('selfReported' in approval[2]).toBe(false);
  });
  it('approval on a record with another honoured block finding emits both events and writes failure and approval fields', async () => {
    const id = 'backlog.fix.enf-mixed';
    const { root, base, sha } = setupRepairRoot(id);
    persistSuppressed(root, id, { covered: ['AC1 does a thing'] }, [ENF_FINDING, SEC_FINDING], { reviewedFrom: base, reviewedTo: sha });
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// hook changed\n']]);
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    const names = h.emit.mock.calls.map((c) => c[0]);
    expect(names.filter((n) => n === 'phase.repair.enforcement_approval')).toHaveLength(1);
    expect(names.filter((n) => n === 'phase.repair.review_record')).toHaveLength(1);
    const fm = fmOf(archivedPath(root, id));
    expect(fm.review_suppression_reason).toMatch(/\bblock_severity_finding\b/);
    expect(fm.review_block_findings).toHaveLength(2);
    expect(fm.review_block_findings).toEqual(expect.arrayContaining([
      'enforcement_modification | .routekit/hooks/x.mjs | hook changed',
      'security_issue | src/s.mjs | secret logged',
    ]));
    expect(fm.enforcement_approval_files).toEqual(['.routekit/hooks/x.mjs']);
    expect(fm.enforcement_approval_commit).toBe(sha);
  });
  it('an enforcementApproval argument, a signature over other bytes or a key outside the anchor is refused', async () => {
    const id = 'backlog.fix.enf-mismatch';
    const { root, sha } = setupEnforcement(id);
    const byArgument = await repair(id, { enforcementApproval: { files: ['.routekit/hooks/x.mjs'], commit: sha } });
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// other bytes\n']]);
    const otherBytes = await repair(id);
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// hook changed\n']], FORGER);
    const forged = await repair(id);
    expect([byArgument, otherBytes, forged].map((r) => [r.reason, r.repaired])).toEqual(Array(3).fill(['enforcement_approval_required', false]));
    expect(forged.enforcementDiff.diff).toContain('.routekit/hooks/x.mjs');
    expect(phaseOf(root, id)).toBe('arch-approved');
  });
  it('an unverifiable phase approval refuses through the handler with phase_approval_unverifiable and still returns the enforcement diff', async () => {
    const id = 'backlog.fix.enf-unverifiable';
    const { root, sha } = setupEnforcement(id);
    writePhaseApproval(root, id, [['.routekit/hooks/x.mjs', '// hook changed\n']]);
    globalThis.__rksPhaseTestAnchor = new Error('trust anchor cannot be read (fixture)');
    const res = await repair(id);
    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe('phase_approval_unverifiable');
    expect(res.anchorReason).toBe('anchor_unreadable');
    expect(res.enforcementFiles).toEqual(['.routekit/hooks/x.mjs']);
    expect(res.evidenceCommit).toBe(sha);
    expect(res.enforcementDiff.ok).toBe(true);
    expect(res.enforcementDiff.diff).toContain('.routekit/hooks/x.mjs');
    expect(res.enforcementDiff.diff).toContain('+// hook changed');
    expect(phaseOf(root, id)).toBe('arch-approved');
  });
});

describe('enforcement diff without a reviewed start', () => {
  /** A repository whose ROOT commit is the `Story:` trailer commit, changing an enforcement file and another file. */
  function setupRootEvidenceRoot(id) {
    const r = tmpRoot('supp-rec-rootev-');
    const remote = tmpRoot('supp-rec-rootev-remote-');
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
    fs.mkdirSync(path.join(r, '.routekit', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(r, '.routekit', 'hooks', 'x.mjs'), '// hook changed\n');
    fs.mkdirSync(path.join(r, 'src'), { recursive: true });
    fs.writeFileSync(path.join(r, 'src', 'other.mjs'), '// other work\n');
    g(r, ['add', '-A']);
    g(r, ['commit', '-m', `feat(off-rail): work\n\nSession: abc\nStory: ${id}`]);
    const sha = g(r, ['rev-parse', 'HEAD']).trim();
    g(r, ['push', '-u', 'origin', 'staging']);
    h.repairRoot = r;
    return { root: r, sha };
  }

  it('root evidence commit with no reviewed range returns the enforcement-only diff', async () => {
    const id = 'backlog.fix.enf-root-evidence';
    const { root, sha } = setupRootEvidenceRoot(id);
    expect(g(root, ['rev-list', '--max-parents=0', 'HEAD']).trim()).toBe(sha);
    persistSuppressed(root, id, { covered: ['AC1 does a thing'] }, [ENF_FINDING], { reviewedFrom: null, reviewedTo: null });
    const res = await repair(id);
    expect(res.reason).toBe('enforcement_approval_required');
    expect(res.evidenceCommit).toBe(sha);
    expect(res.enforcementDiff.ok).toBe(true);
    expect(res.enforcementDiff.diff).toContain('.routekit/hooks/x.mjs');
    expect(res.enforcementDiff.diff).toContain('+// hook changed');
    expect(res.enforcementDiff.diff).not.toContain('src/other.mjs');
  });
  it('evidence commit with a parent and no reviewedFrom diffs that commit alone', async () => {
    const id = 'backlog.fix.enf-no-from';
    const { root, sha } = setupRepairRoot(id);
    fs.writeFileSync(path.join(root, '.routekit', 'hooks', 'x.mjs'), '// later edit\n');
    g(root, ['add', '-A']);
    g(root, ['commit', '-m', 'chore: later enforcement edit']);
    const later = g(root, ['rev-parse', 'HEAD']).trim();
    persistSuppressed(root, id, { covered: ['AC1 does a thing'] }, [ENF_FINDING], { reviewedFrom: null, reviewedTo: later });
    const res = await repair(id);
    expect(res.reason).toBe('enforcement_approval_required');
    expect(res.evidenceCommit).toBe(sha);
    expect(res.enforcementDiff.ok).toBe(true);
    expect(res.enforcementDiff.diff).toContain('+// hook changed');
    expect(res.enforcementDiff.diff).not.toContain('later edit');
    expect(res.enforcementDiff.diff).not.toContain('src/other.mjs');
    expect(res.enforcementDiff.range).toContain(sha);
    expect(res.enforcementDiff.range).not.toContain(later);
  });
});

describe('phase repair without dispositions or approval', () => {
  it('uncertain or not-assessed record repairs with neither', async () => {
    const idU = 'backlog.fix.plain-uncertain';
    const { root: rootU } = setupRepairRoot(idU);
    persistSuppressed(rootU, idU, { uncertain: ['AC2 maybe'] });
    const resU = await repair(idU);
    expect(resU.repaired).toBe(true);
    expect(fmOf(archivedPath(rootU, idU)).review_suppression_reason).toMatch(/\bac_coverage_uncertain\b/);

    const idN = 'backlog.fix.plain-not-assessed';
    const { root: rootN } = setupRepairRoot(idN);
    const suppression = audit.resolvePhaseAdvanceSuppression(undefined);
    expect(audit.writeSuppressionReviewRecord(rootN, idN, suppression, undefined, {}).ok).toBe(true);
    const resN = await repair(idN);
    expect(resN.repaired).toBe(true);
    expect(fmOf(archivedPath(rootN, idN)).review_suppression_reason).toMatch(/\bac_coverage_not_assessed\b/);
  });
  it('truncated record repairs with neither', async () => {
    const id = 'backlog.fix.plain-truncated';
    const { root } = setupRepairRoot(id);
    const step = {
      ...reviewStep({ assessable: false, covered: ['AC1 does a thing'] }),
      diffTruncation: { truncated: true, unseenFiles: ['src/u.mjs'], partialFile: null, originalChars: 300000, includedChars: 200000 },
    };
    const suppression = audit.resolvePhaseAdvanceSuppression(step);
    expect(audit.writeTruncatedReviewRecord(root, id, suppression, {}).ok).toBe(true);
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    expect(res.reviewRecord.status).toBe('truncated_review');
  });
});

describe('phase repair schema', () => {
  it('accepts optional dispositions and enforcementApproval and still requires storyId', async () => {
    const server = await import('../../packages/mcp-rks/src/server.mjs');
    const schema = server.TOOL_ARG_SCHEMAS.rks_phase_repair;
    expect(schema.safeParse({ projectId: 'p', storyId: 's' }).success).toBe(true);
    expect(
      schema.safeParse({
        projectId: 'p',
        storyId: 's',
        dispositions: [{ criterion: 'AC1', kind: 'deferred', reference: 'backlog.feat.x' }],
        enforcementApproval: { files: ['a'], commit: 'abc1234' },
      }).success,
    ).toBe(true);
    expect(schema.safeParse({ projectId: 'p' }).success).toBe(false);
  });
});

// AC14: the real runOffRailEnforcementGate, driven exactly as phase-repair-unreviewed-record.test.mjs
// drives it in 'non-truncated gate-beta review deletes a prior record and repair takes the no-record path'.
const REVIEW_STORY = 'backlog.fix.review-fixture-story';
function setupReviewRoot() {
  const r = tmpRoot('supp-rec-gate-');
  fs.mkdirSync(path.join(r, 'notes'), { recursive: true });
  fs.writeFileSync(
    path.join(r, 'notes', `${REVIEW_STORY}.md`),
    `---\nid: "${REVIEW_STORY}"\ntitle: "Review fixture"\ncreated: 1\nupdated: 2\nphase: "executing"\n---\n\n` +
      '# Review fixture\n\n## Acceptance Criteria\n\n- [ ] AC1 does a thing\n- [ ] AC2 does another\n',
  );
  h.reviewRoot = r;
  return r;
}
const SMALL_DIFF = ['diff --git a/src/small.mjs b/src/small.mjs', 'new file mode 100644', '--- /dev/null', '+++ b/src/small.mjs', '@@ -0,0 +1,1 @@', '+export const x = 1;'].join('\n') + '\n';
const reviewReply = (acCoverage, findings = [], verdict = 'pass') =>
  JSON.stringify({ verdict, summary: 'fixture', findings, acCoverage: { assessed: true, covered: [], notCovered: [], uncertain: [], ...acCoverage } });
const recordDir = (root) => path.join(root, autoPhase.TRUNCATED_REVIEW_STATE_DIR);
async function runGate(reply, gate = 'gate_beta') {
  const root = setupReviewRoot();
  h.reviewDiff = SMALL_DIFF;
  h.reviewNames = 'src/small.mjs\n';
  if (reply instanceof Error) h.chat.mockRejectedValue(reply);
  else h.chat.mockResolvedValue(reply);
  const result = await audit.runOffRailEnforcementGate({
    projectRoot: root,
    projectId: 'review-fixture',
    activeSession: { problemId: REVIEW_STORY, branch: 'staging', headCommit: 'abc1234' },
    changedFiles: ['src/small.mjs'],
    allowedFiles: [],
    gate,
    override: null,
  });
  return { root, result };
}

describe('the enforcement gate writes no review record', () => {
  it('runOffRailEnforcementGate creates no record file for any suppression reason', async () => {
    const notCovered = await runGate(reviewReply({ covered: ['AC1 does a thing'], notCovered: ['AC2 does another'] }));
    expect(notCovered.result.phaseAdvanceSuppression.reason).toMatch(/\bac_not_covered\b/);
    expect(fs.existsSync(recordDir(notCovered.root))).toBe(false);

    const uncertain = await runGate(reviewReply({ covered: ['AC1 does a thing'], uncertain: ['AC2 does another'] }));
    expect(uncertain.result.phaseAdvanceSuppression.reason).toMatch(/\bac_coverage_uncertain\b/);
    expect(fs.existsSync(recordDir(uncertain.root))).toBe(false);

    const notAssessed = await runGate(new Error('reviewer exploded'));
    expect(notAssessed.result.phaseAdvanceSuppression.reason).toMatch(/\bac_coverage_not_assessed\b/);
    expect(fs.existsSync(recordDir(notAssessed.root))).toBe(false);

    const block = await runGate(
      reviewReply({ covered: ['AC1 does a thing', 'AC2 does another'] }, [{ severity: 'block', category: 'security_issue', file: 'src/small.mjs', message: 'fixture block finding' }], 'fail'),
    );
    expect(block.result.phaseAdvanceSuppression.reason).toMatch(/\bblock_severity_finding\b/);
    expect(fs.existsSync(recordDir(block.root))).toBe(false);

    const alpha = await runGate(reviewReply({ covered: ['AC1 does a thing'], notCovered: ['AC2 does another'] }), 'gate_alpha');
    expect(fs.existsSync(recordDir(alpha.root))).toBe(false);

    // Positive control: the directory checked above is the one the writer fills, so the absences are not blind.
    const step = notCovered.result.steps.find((s) => s.step === 'review');
    audit.writeSuppressionReviewRecord(notCovered.root, REVIEW_STORY, notCovered.result.phaseAdvanceSuppression, step, { reviewedFrom: 'abc1234', reviewedTo: 'def5678' });
    expect(fs.readdirSync(recordDir(notCovered.root))).toEqual([`${REVIEW_STORY}.json`]);
  });
});
