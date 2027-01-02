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
// backlog.feat.phase-repair-enforcement-approval-signed: the trust anchor is globalThis.__rksPhaseTestAnchor while a
// test has set it, and the real loader otherwise.
vi.mock('../../packages/mcp-rks/src/shared/guard-approval-verify.mjs', async (io) => {
  const real = await io();
  return {
    ...real,
    loadTrustAnchor: () => (Array.isArray(globalThis.__rksPhaseTestAnchor) ? globalThis.__rksPhaseTestAnchor : real.loadTrustAnchor()),
  };
});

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
const ENF_FILE_2 = '.routekit/hooks/y.mjs';
const gateRecord = { status: 'suppressed_review', enforcementFiles: [ENF_FILE, ENF_FILE_2], notCovered: [] };
const runGate = (phaseApproval, extra = {}) => autoPhase.checkSuppressedRecordGate(gateRecord, { phaseApproval, evidenceCommit: SHA, ...extra });
const FP = 'SHA256:fixturefingerprint';
const verifiedFor = (files, fingerprint = FP) => ({ status: 'verified', fingerprint, files: files.map((p) => ({ path: p, sha256: 'a'.repeat(64) })) });

// Software sk-ssh-ed25519 signatures, as in tests/integration/guard-approval-forgery.test.mjs.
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

describe('enforcement hold is released only by a verified signed phase approval', () => {
  it('a verified phase approval covering every enforcement file passes and records the key fingerprint', () => {
    const r = runGate(verifiedFor([ENF_FILE, ENF_FILE_2]));
    expect(r.ok).toBe(true);
    expect(r.enforcementApproval).toEqual({ files: [ENF_FILE, ENF_FILE_2], commit: SHA, approvedBy: FP, signature: 'verified' });
  });

  it('every phase approval short of verified and complete is refused with the reason, problems, files and commit', () => {
    const cases = [
      null,
      { status: 'missing', message: 'none stored' },
      { status: 'invalid', message: 'bad signature' },
      { status: 'verified', files: [{ path: ENF_FILE }, { path: ENF_FILE_2 }] },
      { status: 'verified', fingerprint: '', files: [{ path: ENF_FILE }, { path: ENF_FILE_2 }] },
      verifiedFor([ENF_FILE]),
      { status: 'unverifiable', reason: 'anchor_missing', message: 'no key enrolled' },
    ];
    const seen = cases.map((c) => {
      const r = runGate(c);
      const error = String(r.refusal?.error);
      return {
        ok: r.ok,
        reason: r.refusal?.reason,
        problems: Array.isArray(r.refusal?.approvalProblems) && r.refusal.approvalProblems.length > 0,
        files: r.refusal?.enforcementFiles,
        commit: r.refusal?.evidenceCommit,
        names: error.includes('routekit phase approve') && error.includes('No tool argument and no chat approval releases this hold'),
      };
    });
    const refused = (reason) => ({ ok: false, reason, problems: true, files: [ENF_FILE, ENF_FILE_2], commit: SHA, names: true });
    expect(seen).toEqual([...Array(6).fill(refused('enforcement_approval_required')), refused('phase_approval_unverifiable')]);
  });

  it('an enforcementApproval option naming exactly the files and the evidence commit releases nothing', () => {
    const r = runGate(null, { enforcementApproval: { files: [ENF_FILE, ENF_FILE_2], commit: SHA } });
    expect(r.ok).toBe(false);
    expect(r.refusal.reason).toBe('enforcement_approval_required');
  });

  it('the handler refuses an exact enforcementApproval argument with no stored phase approval and changes nothing', async () => {
    const id = 'backlog.fix.exact-arg-refused';
    const fx = setupRepairRoot(id);
    writeRecord(fx.root, id, enforcementRecord(id, fx));
    const before = snapshot(fx.root, id);
    const res = await repair(id, { enforcementApproval: { files: [ENF_FILE], commit: fx.sha } });
    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe('enforcement_approval_required');
    expect(res.evidenceCommit).toBe(fx.sha);
    expect(snapshot(fx.root, id)).toEqual(before);
    expect(before.phase).toBe('arch-approved');
  });

  it('a signature over the enforcement bytes at the evidence commit advances and names the key', async () => {
    const id = 'backlog.fix.signed-advances';
    const fx = setupRepairRoot(id);
    writeRecord(fx.root, id, enforcementRecord(id, fx));
    writePhaseApproval(fx.root, id, [[ENF_FILE, '// hook changed\n']]);
    const res = await repair(id);
    expect(res.repaired).toBe(true);
    expect(res.to).toBe('integrated');
    const fm = fmOf(archivedPath(fx.root, id));
    expect(fm.enforcement_approval_commit).toBe(fx.sha);
    expect(fm.enforcement_approval_by).toContain(fingerprintOf(ENROLLED));
    expect(fm.enforcement_approval_by).not.toMatch(/self-reported/);
  });

  it('a signature over other bytes or by a key outside the anchor is refused and changes nothing', async () => {
    const id = 'backlog.fix.signed-wrong';
    const fx = setupRepairRoot(id);
    writeRecord(fx.root, id, enforcementRecord(id, fx));
    const before = snapshot(fx.root, id);
    writePhaseApproval(fx.root, id, [[ENF_FILE, '// hook changed!\n']]);
    const otherBytes = await repair(id);
    writePhaseApproval(fx.root, id, [[ENF_FILE, '// hook changed\n']], FORGER);
    const forged = await repair(id);
    expect([otherBytes.reason, forged.reason]).toEqual(['enforcement_approval_required', 'enforcement_approval_required']);
    expect(otherBytes.approvalProblems.join('\n')).toContain('bytes_differ');
    expect(snapshot(fx.root, id)).toEqual(before);
  });
});

// backlog.fix.phase-repair-approve-command-names-files-and-commit: the refusal's prose sends the user to the returned
// approveCommand (files plus --at=<evidence commit>), not to the bare command that cannot satisfy the check.
describe('the enforcement refusal error points at the returned approveCommand', () => {
  it('AC10: the error names the approveCommand field and the files-and-commit form, not the bare command', () => {
    const approveCommand = `routekit phase approve backlog.fix.x ${ENF_FILE} ${ENF_FILE_2} --at=${SHA}`;
    const r = runGate({ status: 'missing', message: 'none stored', approveCommand });
    expect(r.ok).toBe(false);
    expect(r.refusal.reason).toBe('enforcement_approval_required');
    expect(r.refusal.approveCommand).toBe(approveCommand);
    expect(r.refusal.error).toContain('the user approves by running the approveCommand this refusal returns');
    expect(r.refusal.error).toContain("'routekit phase approve <storyId> <every enforcement file> --at=<evidence commit>'");
    expect(r.refusal.error).toContain('signs the exact bytes of those files at the evidence commit');
    expect(r.refusal.error).not.toContain("'routekit phase approve <storyId>'");
    expect(r.refusal.error).toContain('No tool argument and no chat approval releases this hold');
  });
});

describe('rks_phase_repair tool description', () => {
  it('names the signed approval as the only release, calls enforcementApproval ignored, and the golden pins the same text', () => {
    const golden = JSON.parse(readRepo('tests/integration/fixtures/mcp-surface.golden.json'));
    const tool = findTool(golden, 'rks_phase_repair');
    expect(tool).not.toBeNull();
    expect(tool.description).toContain('routekit phase approve <storyId>');
    expect(tool.description).toContain('The enforcementApproval argument is ignored');
    expect(tool.description).not.toMatch(/self-reported/);
    expect(JSON.stringify(tool)).toContain('Ignored. Kept so an existing caller is not rejected by validation.');
    expect(readRepo('packages/mcp-rks/src/server.mjs')).toContain(JSON.stringify(tool.description));
  });
});
