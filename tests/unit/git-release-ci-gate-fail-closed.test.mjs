/**
 * backlog.fix.release-preflight-fails-open
 *
 * THE DEFECT: the CI gate in runRelease() sat inside `if (ciCheck.status === 0)`
 * with no `else`, and its parse inside a catch that proceeded. A red result WAS
 * gated when reached — the defect was REACHABILITY. Any failure to obtain a
 * verdict fell through to the version bump and the ff-merge.
 *
 * THIS HAPPENED. On 2026-08-17 the local `gh` returned HTTP 404 while staging CI
 * was red (run 32008434128, job `unit-tests (2)`, exit code 1). rks_release
 * returned ok:true and cut v0.39.0 onto `main`.
 *
 * WHY EVERY CASE ASSERTS A LEDGER AND NOT JUST `ok: false`: for a reachability
 * defect a blocking verdict is not the property under test — the gate can return
 * false while the release proceeds anyway. Each blocking case asserts NO mutation
 * was attempted. Those absence assertions would pass vacuously if the harness
 * stopped driving runRelease, so the ordinary-release case asserts the same
 * ledger DOES record a mutation when a release is permitted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import { ensureTelemetryStorage } from '@routekit/telemetry';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn(() => ({ stdout: '', stderr: '', status: 0 })) };
});

vi.mock('../../packages/mcp-rks/src/server/git/git-utils.mjs', () => ({
  runGit: vi.fn(),
  getCurrentBranch: vi.fn(() => 'staging'),
  isProductionBranch: vi.fn(() => false),
}));

vi.mock('../../packages/mcp-rks/src/server/guardrails-audit.mjs', () => ({
  isGuardrailsOffSession: vi.fn(() => true),
}));

const { spawnSync } = await import('child_process');
const { runGit } = await import('../../packages/mcp-rks/src/server/git/git-utils.mjs');
const { runRelease, evaluateCiGate } = await import('../../packages/mcp-rks/src/server/git/git-release.mjs');

const FAKE_ROOT = '/tmp/fake-project-ci-gate';
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLD_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

let ledger;

function ghRuns(runs) {
  return { stdout: JSON.stringify(runs), stderr: '', status: 0 };
}

// backlog.feat.release-skip-stale-ci — a run only counts when it is the CI workflow's run for a
// candidate commit, so the default fixture carries that identity.
const CI_RUN = (over = {}) => ({
  databaseId: 1, url: 'u', status: 'completed', conclusion: 'success', headSha: HEAD_SHA,
  createdAt: '2026-09-29T00:00:00Z', workflowName: 'CI', event: 'push', ...over,
});

function installSpawn({ gh, diff, remote, ancestry } = {}) {
  spawnSync.mockImplementation((cmd, args) => {
    ledger.push({ cmd, args: args || [] });
    if (cmd === 'git' && args[0] === 'remote') {
      return remote || { stdout: 'origin\thttps://github.com/ux287/routekit-shell-core.git (fetch)\n', stderr: '', status: 0 };
    }
    if (cmd === 'git' && args[0] === 'status') return { stdout: '', stderr: '', status: 0 };
    if (cmd === 'git' && args[0] === 'rev-list' && args.includes('--left-right')) {
      return { stdout: '0\t0', stderr: '', status: 0 };
    }
    if (cmd === 'git' && args[0] === 'rev-list' && args.includes('--first-parent')) {
      return { stdout: (ancestry || [HEAD_SHA]).join('\n') + '\n', stderr: '', status: 0 };
    }
    if (cmd === 'git' && args[0] === 'diff' && args.includes('--name-only')) {
      return diff || { stdout: '', stderr: '', status: 0 };
    }
    if (cmd === 'gh' && args[0] === 'run') {
      if (typeof gh === 'function') return gh(args);
      return gh || ghRuns([CI_RUN()]);
    }
    return { stdout: '', stderr: '', status: 0 };
  });
}

/** Structured, not string-flattened — the ledger records cmd and argv separately. */
function mutated() {
  const isGit = (c, verb) => c.cmd === 'git' && c.args[0] === verb;
  return {
    committed: ledger.some(c => isGit(c, 'commit') && c.args.some(a => String(a).includes('chore(release)'))),
    merged: ledger.some(c => isGit(c, 'merge') && c.args.includes('--ff-only')),
    tagged: ledger.some(c => isGit(c, 'tag')),
    pushed: ledger.some(c => isGit(c, 'push')),
  };
}

function expectNoMutation() {
  const m = mutated();
  expect(m.committed, 'a blocked release must not create the bump commit').toBe(false);
  expect(m.merged, 'a blocked release must not ff-merge').toBe(false);
  expect(m.tagged, 'a blocked release must not tag').toBe(false);
  expect(m.pushed, 'a blocked release must not publish').toBe(false);
}

beforeEach(() => {
  vi.clearAllMocks();
  ledger = [];
  fs.mkdirSync(FAKE_ROOT, { recursive: true });
  fs.mkdirSync(`${FAKE_ROOT}/notes`, { recursive: true });
  fs.writeFileSync(`${FAKE_ROOT}/package.json`, JSON.stringify({ name: 't', version: '1.0.0' }, null, 2));
  // All refs resolve to the same sha and merge-bases agree, so every check
  // AFTER the CI gate passes cleanly. This test file is about the gate; a
  // fixture that trips a later guard would prove nothing either way.
  runGit.mockImplementation((root, args) => {
    if (args[0] === 'rev-parse') return HEAD_SHA;
    if (args[0] === 'merge-base') return HEAD_SHA;
    if (args[0] === 'branch') return 'staging';
    if (args[0] === 'tag') return '';
    if (args[0] === 'log') return '';
    return '';
  });
  installSpawn();
});

const release = () => runRelease({ projectRoot: FAKE_ROOT, version: 'patch', changelog: 'Test release notes.', projectId: 'test' });

describe('the gate FAILS CLOSED — five reachability holes, one fixture each', () => {
  it('HOLE 1 — gh exits non-zero (the 404 that shipped v0.39.0)', async () => {
    installSpawn({ gh: { stdout: '', stderr: 'HTTP 404: Not Found', status: 1 } });
    const r = await release();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/could not determine ci status/i);
    expectNoMutation();
  });

  it('HOLE 2 — gh times out (status null, not merely non-zero)', async () => {
    installSpawn({ gh: { stdout: '', stderr: '', status: null } });
    const r = await release();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/could not determine ci status/i);
    expectNoMutation();
  });

  it('HOLE 3 — gh returns unparseable output', async () => {
    installSpawn({ gh: { stdout: 'not json at all', stderr: '', status: 0 } });
    const r = await release();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/could not parse ci status/i);
    expectNoMutation();
  });

  it('HOLE 4 — no CI-workflow run exists for any candidate', async () => {
    installSpawn({ gh: ghRuns([]) });
    const r = await release();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no ci-workflow run was found/i);
    expectNoMutation();
  });

  it('HOLE 5 — the only green run is for an OLDER commit and real code changed since', async () => {
    // Candidate model: OLD_SHA is not a candidate because its diff to HEAD is CI-relevant,
    // so its green run can never decide the verdict.
    installSpawn({
      ancestry: [HEAD_SHA, OLD_SHA],
      diff: { stdout: 'packages/mcp-rks/src/server/exec.mjs\n', stderr: '', status: 0 },
      gh: (args) => ghRuns(args[args.indexOf('--commit') + 1] === OLD_SHA ? [CI_RUN({ headSha: OLD_SHA })] : []),
    });
    const r = await release();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no ci-workflow run was found/i);
    expectNoMutation();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// backlog.feat.release-skip-stale-ci — the CANDIDATE MODEL, driven directly.
// A commit is a candidate when it is HEAD, or a first-parent ancestor that differs from HEAD only
// on CI-ignored paths. The first candidate (newest first) with a CI-workflow run decides.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const P1 = 'cccccccccccccccccccccccccccccccccccccccc';
const P2 = 'dddddddddddddddddddddddddddddddddddddddd';
const GH_REMOTE = { stdout: 'origin\thttps://github.com/ux287/routekit-shell-core.git (fetch)\n', stderr: '', status: 0 };

/**
 * @param {object} o
 * @param {string[]} [o.ancestry] first-parent shas from HEAD
 * @param {Record<string,string|object>} [o.diffs] sha -> `git diff --name-only sha..HEAD` stdout (or a raw result)
 * @param {Record<string,object[]|object>} [o.runs] sha -> runs returned for `--commit sha` (or a raw result)
 */
function sim({ ancestry = [HEAD_SHA], diffs = {}, runs = {}, revParse = () => HEAD_SHA, ciWorkflow, ghAll, branch, commitTimes } = {}) {
  const calls = [];
  const r = evaluateCiGate({
    projectRoot: FAKE_ROOT,
    integration: 'staging',
    revParse,
    ...(ciWorkflow === undefined ? {} : { ciWorkflow }),
    spawn: (cmd, args) => {
      calls.push({ cmd, args: args || [] });
      if (cmd === 'git' && args[0] === 'remote') return GH_REMOTE;
      if (cmd === 'git' && args[0] === 'rev-list') return { stdout: ancestry.join('\n') + '\n', stderr: '', status: 0 };
      if (cmd === 'git' && args[0] === 'diff') {
        const from = String(args[args.length - 1]).split('..')[0];
        const d = diffs[from];
        if (d && typeof d === 'object') return d;
        return { stdout: d ?? '', stderr: '', status: 0 };
      }
      // backlog.fix.release-ci-gate-long-notes-tail: the committer-time read behind a full branch-wide
      // page. `commitTimes` maps sha -> unix seconds (written verbatim), or is a raw result.
      if (cmd === 'git' && args[0] === 'log' && args.includes('--no-walk=unsorted')) {
        if (commitTimes && typeof commitTimes.status !== 'undefined') return commitTimes;
        const lines = args.slice(3).filter((s) => commitTimes && s in commitTimes).map((s) => `${s} ${commitTimes[s]}`);
        return { stdout: lines.join('\n') + '\n', stderr: '', status: 0 };
      }
      if (cmd === 'gh') {
        if (ghAll) return ghAll(args);
        // backlog.fix.release-ci-gate-long-notes-tail: the branch-wide query carries no --commit.
        // `branch` is its runs array, or a raw result; absent, it returns no runs.
        if (!args.includes('--commit')) {
          if (branch && !Array.isArray(branch)) return branch;
          return ghRuns(branch || []);
        }
        const sha = args[args.indexOf('--commit') + 1];
        const v = runs[sha];
        if (v && !Array.isArray(v)) return v;
        return ghRuns(v || []);
      }
      return { stdout: '', stderr: '', status: 0 };
    },
  });
  const ghCalls = calls.filter((c) => c.cmd === 'gh');
  return { r, calls, ghCalls };
}

describe('AC1 — only the CI workflow, only this branch', () => {
  it('every gh run list argv carries --workflow CI and --branch staging by default, and --workflow Build when injected', () => {
    const a = sim({ runs: { [HEAD_SHA]: [CI_RUN()] } });
    expect(a.ghCalls.length).toBeGreaterThan(0);
    for (const c of a.ghCalls) {
      expect(c.args[c.args.indexOf('--workflow') + 1]).toBe('CI');
      expect(c.args[c.args.indexOf('--branch') + 1]).toBe('staging');
    }
    const b = sim({ ciWorkflow: 'Build', runs: { [HEAD_SHA]: [CI_RUN({ workflowName: 'Build' })] } });
    for (const c of b.ghCalls) expect(c.args[c.args.indexOf('--workflow') + 1]).toBe('Build');
    expect(b.r.ok).toBe(true);
  });

  it('a run from another workflow is discarded client-side even when gh ignores --workflow', () => {
    const { r } = sim({ runs: { [HEAD_SHA]: [CI_RUN({ workflowName: 'Check licenses' })] } });
    expect(r.ok).toBe(false);
  });
});

describe('AC2 — a foreign workflow for a non-candidate never decides', () => {
  it('a newer green Check licenses run for a non-candidate sha does not pass, and its sha is not quoted', () => {
    const FOREIGN = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const { r } = sim({
      ghAll: () => ghRuns([CI_RUN({ headSha: FOREIGN, workflowName: 'Check licenses', createdAt: '2026-09-30T00:00:00Z' })]),
    });
    expect(r.ok).toBe(false);
    expect(r.error).not.toContain(FOREIGN.slice(0, 8));
  });
});

describe('AC3-AC5 — HEAD decides when HEAD has a run', () => {
  it('AC3 — HEAD green passes and reports that run; no diff against an arbitrary run sha', () => {
    const { r, calls } = sim({ runs: { [HEAD_SHA]: [CI_RUN({ databaseId: 7 })] } });
    expect(r.ok).toBe(true);
    expect(r.run.databaseId).toBe(7);
    expect(r.run.headSha).toBe(HEAD_SHA);
    expect(calls.some((c) => c.cmd === 'git' && c.args[0] === 'diff')).toBe(false);
  });

  for (const status of ['in_progress', 'queued']) {
    it(`AC4 — HEAD ${status} refuses even with a green CI-ignored-only parent, naming HEAD's run`, () => {
      const { r } = sim({
        ancestry: [HEAD_SHA, P1],
        diffs: { [P1]: 'notes/backlog.x.md\n' },
        runs: { [HEAD_SHA]: [CI_RUN({ databaseId: 9, url: 'https://gh/run/9', status, conclusion: null })], [P1]: [CI_RUN({ headSha: P1 })] },
      });
      expect(r.ok).toBe(false);
      expect(r.error.startsWith('CI in progress at https://gh/run/9')).toBe(true);
      expect(r.run.databaseId).toBe(9);
      expect(r.candidate).toBe(HEAD_SHA);
    });
  }

  it('AC5 — HEAD red refuses with diagnostics even when the parent is green', () => {
    const { r } = sim({
      ancestry: [HEAD_SHA, P1],
      diffs: { [P1]: 'notes/backlog.x.md\n' },
      runs: { [HEAD_SHA]: [CI_RUN({ conclusion: 'failure' })], [P1]: [CI_RUN({ headSha: P1 })] },
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/ci failed/i);
    expect(r).toHaveProperty('diagnostics');
  });
});

describe('AC6-AC8 — the candidate walk', () => {
  it('AC6 — a notes-only HEAD with no run passes on its green parent (the cd505502-on-5a20c9f0 case)', () => {
    const { r } = sim({
      ancestry: [HEAD_SHA, P1],
      diffs: { [P1]: 'notes/backlog.x.md\n' },
      runs: { [P1]: [CI_RUN({ headSha: P1 })] },
    });
    expect(r.ok).toBe(true);
    expect(r.candidate).toBe(P1);
    expect(r.candidateCount).toBe(2);
  });

  it('AC6 — the walk diff is anchored at the ancestor..HEAD, never at production or a tag', () => {
    const { calls } = sim({
      ancestry: [HEAD_SHA, P1],
      diffs: { [P1]: 'notes/backlog.x.md\n' },
      runs: { [P1]: [CI_RUN({ headSha: P1 })] },
    });
    const range = calls.find((c) => c.cmd === 'git' && c.args[0] === 'diff').args.join(' ');
    expect(range).toContain(`${P1}..${HEAD_SHA}`);
    expect(range).not.toMatch(/origin\//);
    expect(range).not.toMatch(/\bv\d+\.\d+\.\d+/);
  });

  it('AC7 — no candidate has a CI run: refuse naming HEAD and the oldest candidate', () => {
    const { r } = sim({
      ancestry: [HEAD_SHA, P1, P2],
      diffs: { [P1]: 'notes/backlog.a.md\n', [P2]: 'packages/mcp-rks/src/server/exec.mjs\n' },
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(HEAD_SHA.slice(0, 8));
    expect(r.error).toContain(P1.slice(0, 8));
    expect(r.error).toMatch(/no ci-workflow run was found/i);
  });

  it('AC8 — a green run only for a commit whose diff is CI-relevant is never the verdict', () => {
    const { r } = sim({
      ancestry: [HEAD_SHA, P1],
      diffs: { [P1]: 'packages/mcp-rks/src/server/exec.mjs\n' },
      runs: { [P1]: [CI_RUN({ headSha: P1 })] },
    });
    expect(r.ok).toBe(false);
    expect(r.run).toBeNull();
  });

  it('a run whose headSha is not the queried candidate is discarded', () => {
    const { r } = sim({ runs: { [HEAD_SHA]: [CI_RUN({ headSha: OLD_SHA })] } });
    expect(r.ok).toBe(false);
  });
});

// backlog.fix.release-ci-gate-bound-refuses-before-head-verdict — the walk bound limits how far
// back candidates are searched; it never refuses before the candidates inside it are queried.
describe('LONG TAIL — the walk bound limits the search, never pre-empts a verdict', () => {
  const TAIL = Array.from({ length: 40 }, (_, i) => String(i).padStart(40, '9'));
  const LONG = [HEAD_SHA, ...TAIL];
  const shaOf = (c) => c.args[c.args.indexOf('--commit') + 1];

  it('HEAD green over a 40-commit CI-ignored-only tail passes with runSha HEAD', () => {
    const { r } = sim({ ancestry: LONG, runs: { [HEAD_SHA]: [CI_RUN()] } });
    expect(r.ok, r.error).toBe(true);
    expect(r.runSha).toBe(HEAD_SHA);
    expect(r.candidate).toBe(HEAD_SHA);
  });

  it('HEAD in progress over a long tail refuses with the CI in progress verdict, not the bound', () => {
    const { r } = sim({ ancestry: LONG, runs: { [HEAD_SHA]: [CI_RUN({ status: 'in_progress', conclusion: '' })] } });
    expect(r.ok).toBe(false);
    expect(r.error.startsWith('CI in progress at')).toBe(true);
    expect(r.candidate).toBe(HEAD_SHA);
    expect(r.error).not.toContain('the candidate walk is bounded');
  });

  it('HEAD failed over a long tail refuses with the CI failed verdict and diagnostics, not the bound', () => {
    const { r } = sim({ ancestry: LONG, runs: { [HEAD_SHA]: [CI_RUN({ conclusion: 'failure' })] } });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/ci failed/i);
    expect(r).toHaveProperty('diagnostics');
    expect(r.error).not.toContain('the candidate walk is bounded');
  });

  it('no HEAD run, a green ancestor within the bound passes with runSha that ancestor', () => {
    const target = LONG[2];
    const { r } = sim({ ancestry: LONG, runs: { [target]: [CI_RUN({ headSha: target })] } });
    expect(r.ok, r.error).toBe(true);
    expect(r.runSha).toBe(target);
  });

  it('no run within the bound refuses naming HEAD and stating no CI-workflow run was found', () => {
    const { r } = sim({ ancestry: LONG });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(HEAD_SHA.slice(0, 8));
    expect(r.error).toMatch(/no ci-workflow run was found/i);
    expect(r.error).toContain('Refusing to release without a verdict');
  });

  // backlog.fix.release-ci-gate-long-notes-tail reversed the premise of the test that stood here
  // (a green run beyond the bound is never queried and never passes): a candidate older than the
  // newest 25 is now read from ONE branch-wide query. Both old halves stay pinned: it is never
  // queried per commit, and it never passes when only the per-commit lookup would return it.
  it('a green run beyond the per-commit bound is never queried per commit and never passes unless the branch-wide query returns it', () => {
    const far = LONG[30];
    const perCommitOnly = sim({ ancestry: LONG, runs: { [far]: [CI_RUN({ headSha: far })] } });
    expect(perCommitOnly.r.ok).toBe(false);
    expect(perCommitOnly.ghCalls.map(shaOf)).not.toContain(far);
    const wide = sim({ ancestry: LONG, branch: [CI_RUN({ headSha: far })] });
    expect(wide.r.ok, wide.r.error).toBe(true);
    expect(wide.r.runSha).toBe(far);
    expect(wide.ghCalls.map(shaOf)).not.toContain(far);
    expect(wide.ghCalls.filter((c) => !c.args.includes('--commit'))).toHaveLength(1);
  });

  it('a foreign-workflow or foreign-sha run on HEAD over a long tail does not count', () => {
    expect(sim({ ancestry: LONG, runs: { [HEAD_SHA]: [CI_RUN({ workflowName: 'Check licenses' })] } }).r.ok).toBe(false);
    expect(sim({ ancestry: LONG, runs: { [HEAD_SHA]: [CI_RUN({ headSha: OLD_SHA })] } }).r.ok).toBe(false);
  });

  it('no candidate is queried twice and gh run list calls stay bounded', () => {
    const green = sim({ ancestry: LONG, runs: { [HEAD_SHA]: [CI_RUN()] } });
    expect(green.ghCalls).toHaveLength(1);
    const none = sim({ ancestry: LONG });
    const shas = none.ghCalls.map(shaOf);
    expect(new Set(shas).size).toBe(shas.length);
    expect(shas.length).toBeGreaterThan(1);
    expect(shas.length).toBeLessThanOrEqual(26);
  });

  it('a short tail closing on a CI-relevant commit queries HEAD, P1, P2 in order and refuses as today', () => {
    const P3 = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const { r, ghCalls } = sim({ ancestry: [HEAD_SHA, P1, P2, P3], diffs: { [P3]: 'packages/mcp-rks/src/server/exec.mjs\n' } });
    expect(r.ok).toBe(false);
    expect(ghCalls.map(shaOf)).toEqual([HEAD_SHA, P1, P2]);
    expect(r.error).toContain(HEAD_SHA.slice(0, 8));
    expect(r.error).toContain(P2.slice(0, 8));
  });
});

// backlog.fix.release-ci-gate-long-notes-tail — the per-commit query bound (25) and the local walk
// bound (500) are separate. Candidates older than the newest 25 are read from ONE branch-wide
// gh run list of the CI workflow, bound client-side to exactly those candidates.
describe('LONG NOTES TAIL — older candidates are read from one branch-wide query', () => {
  const NOTES = Array.from({ length: 40 }, (_, i) => String(i).padStart(40, '7'));
  const LAST = '5'.repeat(40);
  const BEFORE = '6'.repeat(40);
  // The observed shape: HEAD, 40 CI-ignored-only commits, the last CI-relevant commit, and its
  // CI-relevant parent, which closes the walk.
  const SHAPE = [HEAD_SHA, ...NOTES, LAST, BEFORE];
  const SHAPE_DIFFS = { [BEFORE]: 'packages/mcp-rks/src/server/exec.mjs\n' };
  const CANDIDATES = [HEAD_SHA, ...NOTES, LAST];
  const DEEP = NOTES[30];
  const NEWER_DEEP = NOTES[26];
  // 'e' + zero-padded index keeps all 500 shas distinct (a bare padStart with '8' maps 8 and 88 to one sha).
  const WALK = [HEAD_SHA, ...Array.from({ length: 500 }, (_, i) => `e${String(i).padStart(39, '0')}`)];
  const commitOf = (c) => (c.args.includes('--commit') ? c.args[c.args.indexOf('--commit') + 1] : null);
  const wideCalls = (ghCalls) => ghCalls.filter((c) => !c.args.includes('--commit'));
  const shape = (o = {}) => sim({ ancestry: SHAPE, diffs: SHAPE_DIFFS, ...o });

  it('AC1 — no run on the newest 25 makes exactly one branch-wide gh run list and a green run on an older candidate passes', () => {
    const { r, ghCalls } = shape({ branch: [CI_RUN({ headSha: DEEP, databaseId: 30 })] });
    expect(r.ok, r.error).toBe(true);
    expect(r.runSha).toBe(DEEP);
    expect(r.candidate).toBe(DEEP);
    expect(r.run.databaseId).toBe(30);
    const wide = wideCalls(ghCalls);
    expect(wide).toHaveLength(1);
    const a = wide[0].args;
    expect(a.slice(0, 2)).toEqual(['run', 'list']);
    expect(a[a.indexOf('--workflow') + 1]).toBe('CI');
    expect(a[a.indexOf('--branch') + 1]).toBe('staging');
    expect(a[a.indexOf('--limit') + 1]).toBe('100');
    expect(a).not.toContain('--commit');
    expect(ghCalls).toHaveLength(26);
  });

  it('AC1 — an older candidate decides with its newest run in either array order', () => {
    const OLD = '2026-01-01T00:00:00Z';
    const NEW = '2026-09-29T12:00:00Z';
    const red = shape({ branch: [CI_RUN({ headSha: DEEP, databaseId: 1, createdAt: OLD }), CI_RUN({ headSha: DEEP, databaseId: 2, conclusion: 'failure', createdAt: NEW })] }).r;
    expect(red.ok).toBe(false);
    expect(red.error).toMatch(/ci failed/i);
    expect(red.run.databaseId).toBe(2);
    const green = shape({ branch: [CI_RUN({ headSha: DEEP, databaseId: 2, createdAt: NEW }), CI_RUN({ headSha: DEEP, databaseId: 1, conclusion: 'failure', createdAt: OLD })] }).r;
    expect(green.ok, green.error).toBe(true);
    expect(green.run.databaseId).toBe(2);
  });

  it('AC1 — an older candidate whose newest run is in progress refuses with CI in progress at', () => {
    const { r } = shape({ branch: [CI_RUN({ headSha: DEEP, url: 'https://gh/run/30', status: 'in_progress', conclusion: null })] });
    expect(r.ok).toBe(false);
    expect(r.error.startsWith('CI in progress at https://gh/run/30')).toBe(true);
    expect(r.candidate).toBe(DEEP);
  });

  it('AC1 — an older candidate whose newest run failed refuses with CI failed and diagnostics', () => {
    const { r } = shape({ branch: [CI_RUN({ headSha: DEEP, conclusion: 'failure' })] });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/ci failed/i);
    expect(r).toHaveProperty('diagnostics');
    expect(r.candidate).toBe(DEEP);
  });

  it('AC2 — the newest 25 are queried one commit at a time and a run on the 25th decides with no branch-wide query', () => {
    const last25 = CANDIDATES[24];
    const { r, ghCalls } = shape({
      runs: { [last25]: [CI_RUN({ headSha: last25 })] },
      branch: [CI_RUN({ headSha: LAST, conclusion: 'failure' })],
    });
    expect(r.ok, r.error).toBe(true);
    expect(r.runSha).toBe(last25);
    expect(wideCalls(ghCalls)).toHaveLength(0);
    expect(ghCalls.map(commitOf)).toEqual(CANDIDATES.slice(0, 25));
    for (const c of ghCalls) expect(c.args[c.args.indexOf('--limit') + 1]).toBe('20');
  });

  it('AC2 — a red run on one of the newest 25 refuses per commit even when an older candidate is green', () => {
    const near = CANDIDATES[5];
    const { r, ghCalls } = shape({
      runs: { [near]: [CI_RUN({ headSha: near, conclusion: 'failure' })] },
      branch: [CI_RUN({ headSha: LAST })],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/ci failed/i);
    expect(r.candidate).toBe(near);
    expect(wideCalls(ghCalls)).toHaveLength(0);
  });

  it('AC3 — the walk reads rev-list --max-count=501 and a walk cut at 500 with no bound run refuses naming the bound', () => {
    const beyond = WALK[500];
    const { r, calls, ghCalls } = sim({ ancestry: WALK, branch: [CI_RUN({ headSha: beyond })] });
    const revList = calls.find((c) => c.cmd === 'git' && c.args[0] === 'rev-list');
    expect(revList.args).toContain('--first-parent');
    expect(revList.args).toContain('--max-count=501');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('more than 500 CI-ignored-only commits');
    expect(r.error).toContain('Refusing to release without a verdict');
    expect(r.candidateCount).toBe(500);
    expect(wideCalls(ghCalls)).toHaveLength(1);
  });

  it('AC3 — a green run on the 500th candidate is reached through the branch-wide query', () => {
    const { r } = sim({ ancestry: WALK, branch: [CI_RUN({ headSha: WALK[499] })] });
    expect(r.ok, r.error).toBe(true);
    expect(r.runSha).toBe(WALK[499]);
    expect(r.candidateCount).toBe(500);
  });

  it('AC4 — a failed or queued run on a newer older candidate refuses even when an older candidate has a green run', () => {
    const greenLast = CI_RUN({ headSha: LAST, databaseId: 41 });
    const red = shape({ branch: [greenLast, CI_RUN({ headSha: NEWER_DEEP, databaseId: 27, conclusion: 'failure' })] }).r;
    expect(red.ok).toBe(false);
    expect(red.error).toMatch(/ci failed/i);
    expect(red.candidate).toBe(NEWER_DEEP);
    const running = shape({ branch: [greenLast, CI_RUN({ headSha: NEWER_DEEP, databaseId: 27, status: 'queued', conclusion: null })] }).r;
    expect(running.ok).toBe(false);
    expect(running.error.startsWith('CI in progress at')).toBe(true);
    expect(running.candidate).toBe(NEWER_DEEP);
  });

  it('AC5 — the branch-wide query fails closed with four distinct refusals', () => {
    const wide = [
      shape({ branch: { stdout: '', stderr: 'HTTP 502', status: 1 } }).r,
      shape({ branch: { stdout: '', stderr: '', status: null } }).r,
      shape({ branch: { stdout: 'not json', stderr: '', status: 0 } }).r,
      shape({ branch: ghRuns({ runs: [CI_RUN({ headSha: LAST })] }) }).r,
    ];
    for (const e of wide) {
      expect(e.ok).toBe(false);
      expect(e.error).toContain('Refusing to release without a verdict');
    }
    const perCommit = [
      sim({ runs: { [HEAD_SHA]: { stdout: '', stderr: 'HTTP 502', status: 1 } } }).r,
      sim({ runs: { [HEAD_SHA]: { stdout: '', stderr: '', status: null } } }).r,
      sim({ runs: { [HEAD_SHA]: { stdout: 'not json', stderr: '', status: 0 } } }).r,
    ];
    const all = [...wide, ...perCommit, shape().r];
    expect(new Set(all.map((e) => e.error)).size).toBe(all.length);
  });

  it('AC6 — another workflow, the parent that closes the walk, or a non-candidate sha never decides', () => {
    const foreign = shape({ branch: [CI_RUN({ headSha: LAST, workflowName: 'Check licenses' })] }).r;
    expect(foreign.ok).toBe(false);
    expect(foreign.run).toBeNull();
    const closer = shape({ branch: [CI_RUN({ headSha: BEFORE })] }).r;
    expect(closer.ok).toBe(false);
    expect(closer.run).toBeNull();
    expect(closer.error).not.toContain(BEFORE.slice(0, 8));
    const stranger = shape({ branch: [CI_RUN({ headSha: OLD_SHA })] }).r;
    expect(stranger.ok).toBe(false);
    expect(stranger.run).toBeNull();
  });

  it('AC4 — a run the branch-wide page binds to one of the newest 25 candidates refuses', () => {
    const { r, ghCalls } = shape({
      branch: [CI_RUN({ headSha: LAST, databaseId: 41 }), CI_RUN({ headSha: HEAD_SHA, databaseId: 4, status: 'in_progress', conclusion: null })],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Refusing to release without a verdict');
    expect(r.error).toContain(HEAD_SHA.slice(0, 8));
    expect(r.run).toBeNull();
    expect(wideCalls(ghCalls)).toHaveLength(1);
  });

  // ARCH round 2: page depth is observed from the page's oldest createdAt and the newer candidates'
  // committer times, never inferred from which shas the page's runs carry.
  it('AC6 — a full page decides on an older candidate only when its oldest run predates every newer candidate commit by more than the skew margin', () => {
    const BASE = Date.UTC(2026, 0, 1);
    const at = (m) => new Date(BASE + m * 60_000).toISOString();
    const NEWER = NOTES.slice(24);
    const committedAt = (m) => Object.fromEntries(NEWER.map((s) => [s, Math.floor((BASE + m * 60_000) / 1000)]));
    const fullPage = Array.from({ length: 100 }, (_, i) => CI_RUN({ headSha: LAST, databaseId: 1000 + i, createdAt: at(i) }));
    const shallow = shape({ branch: fullPage, commitTimes: committedAt(-30) }).r;
    expect(shallow.ok).toBe(false);
    expect(shallow.error).toContain('cannot be ruled out');
    expect(shallow.error).toContain('Refusing to release without a verdict');
    const recentStranger = [...fullPage.slice(1), CI_RUN({ headSha: OLD_SHA, databaseId: 2000, createdAt: at(500) })];
    const stranger = shape({ branch: recentStranger, commitTimes: committedAt(-30) }).r;
    expect(stranger.ok).toBe(false);
    expect(stranger.error).toContain('cannot be ruled out');
    expect(stranger.error).toContain('Refusing to release without a verdict');
    const margin = shape({ branch: fullPage, commitTimes: committedAt(9) }).r;
    expect(margin.ok).toBe(false);
    expect(margin.error).toContain('cannot be ruled out');
    const deep = shape({ branch: fullPage, commitTimes: committedAt(60) });
    expect(deep.r.ok, deep.r.error).toBe(true);
    expect(deep.r.runSha).toBe(LAST);
    const timeReads = deep.calls.filter((c) => c.cmd === 'git' && c.args.includes('--no-walk=unsorted'));
    expect(timeReads).toHaveLength(1);
    expect(timeReads[0].args.filter((a) => NEWER.includes(a))).toEqual(NEWER);
    expect(timeReads[0].args).not.toContain(LAST);
  });

  it('AC6 — a full page refuses when its depth cannot be read', () => {
    const BASE = Date.UTC(2026, 0, 1);
    const at = (m) => new Date(BASE + m * 60_000).toISOString();
    const NEWER = NOTES.slice(24);
    const deepTimes = Object.fromEntries(NEWER.map((s) => [s, Math.floor((BASE + 3_600_000) / 1000)]));
    const fullPage = Array.from({ length: 100 }, (_, i) => CI_RUN({ headSha: LAST, databaseId: 1000 + i, createdAt: at(i) }));
    const noCreatedAt = [...fullPage.slice(1), CI_RUN({ headSha: OLD_SHA, databaseId: 2000, createdAt: undefined })];
    const missingOne = { ...deepTimes };
    delete missingOne[NEWER[3]];
    const unreadableOne = { ...deepTimes, [NEWER[3]]: 'soon' };
    const refusals = [
      shape({ branch: noCreatedAt, commitTimes: deepTimes }).r,
      shape({ branch: fullPage, commitTimes: { stdout: '', stderr: 'fatal: bad object', status: 128 } }).r,
      shape({ branch: fullPage, commitTimes: { stdout: '', stderr: '', status: null } }).r,
      shape({ branch: fullPage, commitTimes: missingOne }).r,
      shape({ branch: fullPage, commitTimes: unreadableOne }).r,
      shape({ branch: fullPage }).r,
    ];
    for (const e of refusals) {
      expect(e.ok).toBe(false);
      expect(e.error).toContain('Refusing to release without a verdict');
      expect(e.error).not.toContain('cannot be ruled out');
      expect(e.run).toBeNull();
    }
    expect(refusals[1].error).not.toBe(refusals[2].error);
    expect(refusals[0].error).not.toBe(refusals[1].error);
    expect(refusals[1].error).not.toBe(refusals[3].error);
  });

  it('AC7 — every no-run refusal that is not the walk bound ends with the verdict sentence', () => {
    const closed = sim({ ancestry: [HEAD_SHA, P1, P2], diffs: { [P2]: 'packages/mcp-rks/src/server/exec.mjs\n' } }).r;
    const outOfHistory = sim({ ancestry: [HEAD_SHA, P1], diffs: { [P1]: 'notes/backlog.a.md\n' } }).r;
    for (const r of [closed, outOfHistory, shape().r]) {
      expect(r.ok).toBe(false);
      expect(r.error).toContain('push and let CI run before releasing. Refusing to release without a verdict.');
    }
  });

  it('AC8 — the observed shape passes on the last CI-relevant commit', () => {
    const { r, ghCalls } = shape({ branch: [CI_RUN({ headSha: LAST })] });
    expect(r.ok, r.error).toBe(true);
    expect(r.runSha).toBe(LAST);
    expect(r.candidateCount).toBe(42);
    expect(ghCalls.map(commitOf).filter(Boolean)).toEqual(CANDIDATES.slice(0, 25));
    expect(wideCalls(ghCalls)).toHaveLength(1);
  });
});

describe('RUN ORDERING — newest by createdAt within one candidate, in either array order', () => {
  const OLD_GREEN = CI_RUN({ databaseId: 1, createdAt: '2026-01-01T00:00:00Z' });
  const NEW_RED = CI_RUN({ databaseId: 2, conclusion: 'failure', createdAt: '2026-09-29T12:00:00Z' });
  it('a stale green never masks a newer red — supplied first', () => {
    expect(sim({ runs: { [HEAD_SHA]: [OLD_GREEN, NEW_RED] } }).r.ok).toBe(false);
  });
  it('a stale green never masks a newer red — supplied last', () => {
    expect(sim({ runs: { [HEAD_SHA]: [NEW_RED, OLD_GREEN] } }).r.ok).toBe(false);
  });
  it("refuses when a candidate's runs cannot be ordered (missing createdAt)", () => {
    const { r } = sim({ runs: { [HEAD_SHA]: [CI_RUN({ createdAt: '' }), CI_RUN({ databaseId: 3 })] } });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no createdAt/i);
  });
});

describe('AC9 — every way of not obtaining a verdict refuses, each with a distinct error', () => {
  it('nine refusals, pairwise distinct', () => {
    const errs = [
      sim({ runs: { [HEAD_SHA]: { stdout: '', stderr: 'HTTP 404', status: 1 } } }).r,
      sim({ runs: { [HEAD_SHA]: { stdout: '', stderr: '', status: null } } }).r,
      sim({ runs: { [HEAD_SHA]: { stdout: 'not json', stderr: '', status: 0 } } }).r,
      sim({ runs: { [HEAD_SHA]: [CI_RUN({ createdAt: '' }), CI_RUN({ databaseId: 3 })] } }).r,
      sim({ revParse: () => '' }).r,
      sim({ revParse: () => { throw new TypeError('boom'); } }).r,
      sim({ ancestry: [HEAD_SHA, P1], diffs: { [P1]: { stdout: '', stderr: 'fatal: bad object', status: 128 } } }).r,
      sim({ ancestry: [HEAD_SHA, ...Array.from({ length: 40 }, (_, i) => String(i).padStart(40, 'f'))] }).r,
      sim({ ciWorkflow: '' }).r,
    ];
    for (const e of errs) expect(e.ok).toBe(false);
    expect(new Set(errs.map((e) => e.error)).size).toBe(errs.length);
  });

  it('a throwing revParse is caught, never a raw exception', () => {
    let r;
    expect(() => { r = sim({ revParse: () => { throw new TypeError('boom'); } }).r; }).not.toThrow();
    expect(r.error).toMatch(/CI status could not be determined/i);
  });
});

describe('AC10 — every verdict names its run and candidate', () => {
  it('the pass and a run-based refusal expose run identity, candidate and count; the no-run refusal says so', () => {
    const pass = sim({ runs: { [HEAD_SHA]: [CI_RUN()] } }).r;
    const red = sim({ runs: { [HEAD_SHA]: [CI_RUN({ conclusion: 'failure' })] } }).r;
    for (const v of [pass, red]) {
      expect(Object.keys(v.run).sort()).toEqual(['createdAt', 'databaseId', 'event', 'headSha', 'workflowName']);
      expect(v.candidate).toBe(HEAD_SHA);
      expect(v.candidateCount).toBe(1);
    }
    const none = sim().r;
    expect(none.error).toMatch(/no ci-workflow run was found/i);
  });
});

describe('AC13 — ciWorkflow comes from .rks/project.json', () => {
  it('omitted behaves exactly like "CI"', () => {
    const a = sim({ runs: { [HEAD_SHA]: [CI_RUN()] } });
    const b = sim({ ciWorkflow: 'CI', runs: { [HEAD_SHA]: [CI_RUN()] } });
    expect(a.r).toEqual(b.r);
  });

  for (const bad of ['', '   ', 42, null, ['CI'], { name: 'CI' }]) {
    it(`a malformed ciWorkflow (${JSON.stringify(bad)}) refuses before any gh run list`, () => {
      const { r, ghCalls } = sim({ ciWorkflow: bad });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('ciWorkflow');
      expect(r.error).toContain('.rks/project.json');
      expect(ghCalls.length).toBe(0);
    });
  }

  it('runRelease passes projectJson.ciWorkflow through, and defaults to CI', async () => {
    const workflowsSeen = () => ledger.filter((c) => c.cmd === 'gh' && c.args[0] === 'run' && c.args[1] === 'list').map((c) => c.args[c.args.indexOf('--workflow') + 1]);
    installSpawn({ gh: ghRuns([CI_RUN({ workflowName: 'Build' })]) });
    await runRelease({ projectRoot: FAKE_ROOT, version: 'patch', changelog: 'Test release notes.', projectId: 'test', projectJson: { ciWorkflow: 'Build' } });
    expect(workflowsSeen().length).toBeGreaterThan(0);
    expect(new Set(workflowsSeen())).toEqual(new Set(['Build']));

    for (const projectJson of [null, {}]) {
      ledger = [];
      installSpawn();
      await runRelease({ projectRoot: FAKE_ROOT, version: 'patch', changelog: 'Test release notes.', projectId: 'test', projectJson });
      expect(workflowsSeen().length).toBeGreaterThan(0);
      expect(new Set(workflowsSeen())).toEqual(new Set(['CI']));
    }
  });
});

describe('ORDINARY RELEASE — the everyday case must still work', () => {
  it('passes on a notes-only tail over a green CI-relevant parent, and DOES mutate', async () => {
    installSpawn({
      ancestry: [HEAD_SHA, OLD_SHA],
      diff: { stdout: 'notes/backlog.feat.x.md\n.rks/project.json\n', stderr: '', status: 0 },
      gh: (args) => ghRuns(args[args.indexOf('--commit') + 1] === OLD_SHA ? [CI_RUN({ headSha: OLD_SHA })] : []),
    });
    const r = await release();
    // POSITIVE CONTROL for every expectNoMutation() above.
    const m = mutated();
    expect(m.committed && m.merged, 'a permitted release must commit AND merge').toBe(true);
    expect(r.ok).toBe(true);
  });
});

describe('APPLICABILITY — the no-GitHub-remote carve-out must not become a bypass', () => {
  it('passes when the project genuinely has no GitHub remote (CI cannot exist)', async () => {
    // Requiring a verdict here would block every release in every non-GitHub
    // project — the same unusable-gate failure as blocking a notes-only tail.
    installSpawn({
      remote: { stdout: 'origin\tgit@gitlab.com:acme/thing.git (fetch)\n', stderr: '', status: 0 },
      gh: { stdout: '', stderr: 'no gh here', status: 1 },
    });
    const r = await release();
    expect(r.ok).not.toBe(false);
  });

  it('still BLOCKS when a GitHub remote exists and gh is unreachable', async () => {
    // The carve-out is applicability, not permission.
    installSpawn({ gh: { stdout: '', stderr: 'HTTP 404', status: 1 } });
    const r = await release();
    expect(r.ok).toBe(false);
    expectNoMutation();
  });

  it('BLOCKS when applicability itself cannot be determined', async () => {
    // An unobtainable answer must not read as permission — that is the original
    // defect in a different coat.
    installSpawn({ remote: { stdout: '', stderr: 'fatal: not a git repository', status: 128 } });
    const r = await release();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/could not determine whether/i);
    expectNoMutation();
  });
});

describe('THE OVERRIDE — deliberate, reasoned, and never silent', () => {
  const OVERRIDE = { enabled: true, reason: 'CI unreachable during incident 2026-08-17; verified locally' };

  function events(type) {
    const collector = ensureTelemetryStorage(FAKE_ROOT);
    return ((collector.emit?.mock?.calls) || [])
      .filter(([t]) => t === type)
      .map(([, , payload]) => payload || {});
  }

  it('permits the release past a blocking verdict when a reason is supplied', async () => {
    installSpawn({ gh: { stdout: '', stderr: 'HTTP 404', status: 1 } });
    const r = await runRelease({
      projectRoot: FAKE_ROOT, version: 'patch', changelog: 'Test release notes.', projectId: 'test', enforcementOverride: OVERRIDE,
    });
    expect(r.ok).toBe(true);
    const m = mutated();
    expect(m.committed && m.merged, 'an overridden release must actually proceed').toBe(true);
  });

  it('an applied override is NEVER silent — the reason reaches telemetry', async () => {
    installSpawn({ gh: { stdout: '', stderr: 'HTTP 404', status: 1 } });
    await runRelease({
      projectRoot: FAKE_ROOT, version: 'patch', changelog: 'Test release notes.', projectId: 'test', enforcementOverride: OVERRIDE,
    });
    // Read off the recording seat. An override that leaves no trace is
    // indistinguishable from the fail-open this gate exists to prevent.
    const complete = events('release.complete');
    expect(complete.length).toBeGreaterThan(0);
    expect(complete[complete.length - 1].ciGateOverridden).toBe(true);
    expect(complete[complete.length - 1].overrideReason).toContain('CI unreachable');
  });

  it('does NOT mark itself applied when the gate is not blocking', async () => {
    // The conjunction must be standalone. If overrideApplied were folded into
    // the blocking branch, an override supplied on a green release would claim
    // credit it did not earn — and the audit trail would lie in the other
    // direction.
    installSpawn();
    await runRelease({
      projectRoot: FAKE_ROOT, version: 'patch', changelog: 'Test release notes.', projectId: 'test', enforcementOverride: OVERRIDE,
    });
    const complete = events('release.complete');
    expect(complete.length).toBeGreaterThan(0);
    expect(complete[complete.length - 1].ciGateOverridden).toBeUndefined();
  });

  it('a blocked release without an override emits release.failed', async () => {
    // This return previously emitted nothing; the only path to release.failed
    // was throwing into the outer catch, which the D2 fix removes.
    installSpawn({ gh: { stdout: '', stderr: 'HTTP 404', status: 1 } });
    const r = await release();
    expect(r.ok).toBe(false);
    const failed = events('release.failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[failed.length - 1].reason).toBe('ci_gate_blocked');
  });
});
