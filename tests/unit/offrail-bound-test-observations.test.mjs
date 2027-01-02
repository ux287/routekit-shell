/**
 * backlog.fix.offrail-criteria-decided-from-bound-test-evidence (AC1, AC2)
 *
 * runObservedTests forwards the collector's raw per-test observations (testObservations,
 * testRunner) only when every outcome was attributed to a requested file, and
 * gatherObservedTestEvidence copies them into the observed evidence the gate hands runReview.
 * The harness mirrors tests/unit/ship-review-observed-test-evidence.test.mjs: the reviewer LLM,
 * git (child_process spawnSync), the project registry and the story note are stubbed; the test
 * runner the gate calls is an injected function. No real subprocess runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FAKE_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'bound-test-observations-nonexistent-root');

const chatMock = vi.fn();
const spawnSyncMock = vi.fn();
const readNoteMock = vi.fn(() => null);
const runReviewSpy = vi.fn();

let contextRoot = FAKE_ROOT;

vi.mock('../../packages/mcp-rks/src/llm/clients.mjs', () => ({
  loadEnv: vi.fn(() => ({ anthropicKey: 'test-key-not-a-real-credential' })),
  createAnthropicClient: vi.fn(() => ({ stub: true })),
  callAnthropicChat: (...args) => chatMock(...args),
  DEFAULT_LLM_TIMEOUT_MS: 30_000,
}));

vi.mock('../../packages/mcp-rks/src/server/project.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async () => ({ record: { root: contextRoot } })),
}));

vi.mock('../../packages/mcp-rks/src/dendron.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveNotesDir: vi.fn((root) => path.join(root, 'notes')),
  readNote: (...args) => readNoteMock(...args),
}));

vi.mock('@routekit/rag', () => ({ runRagQuery: vi.fn(async () => ({ ok: false, matches: [] })) }));

// review.mjs and guardrails-audit.mjs import from 'child_process' (not 'node:child_process').
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  spawnSync: (...args) => spawnSyncMock(...args),
}));

// The gate resolves review.mjs by dynamic import; this wrapper records the arguments the gate
// hands runReview and then runs the REAL runReview.
vi.mock('../../packages/mcp-rks/src/server/review.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runReview: (...args) => {
      runReviewSpy(...args);
      return actual.runReview(...args);
    },
  };
});

const auditMod = await import('../../packages/mcp-rks/src/server/guardrails-audit.mjs');
const { runOffRailEnforcementGate } = auditMod;
const runObservedTests = (...args) => auditMod.runObservedTests(...args);
const { parseVitestJsonReport } = await import('../../packages/mcp-rks/src/exec/test-results.mjs');

const REVIEWED_SHA = 'abc1234def5678abc1234def5678abc1234def56';
const STORY_ID = 'backlog.fix.bound-observations-fixture';
const W = 'tests/unit/widget.test.mjs';
const ADAPTER_ROOT = path.join(REPO_ROOT, 'tests', '.tmp', 'bound-test-observations-adapter-root');

const DIFF =
  [
    'diff --git a/src/feature.mjs b/src/feature.mjs',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/feature.mjs',
    '@@ -0,0 +1,1 @@',
    '+export const feature = 1;',
  ].join('\n') + '\n';

function gitImpl(_cmd, args = []) {
  if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${REVIEWED_SHA}\n`, stderr: '', status: 0 };
  if (args[0] === 'log') return { stdout: '', stderr: '', status: 0 };
  if (args.includes('--name-only')) return { stdout: 'src/feature.mjs\n', stderr: '', status: 0 };
  return { stdout: DIFF, stderr: '', status: 0 };
}

// The shape spawnTestRun returns when collectTestResults is set.
const runResult = ({ exitCode, testResults }) => ({
  passed: exitCode === 0,
  skipped: false,
  output: 'vitest output',
  summary: exitCode === 0 ? 'all tests passed' : 'tests failed',
  exitCode,
  spawnError: null,
  executedCount: null,
  command: { cmd: 'node', args: ['scripts/vitest-runner.mjs'] },
  testResults,
});

const observe = (testResults, exitCode = 0) =>
  runObservedTests(ADAPTER_ROOT, { testPaths: [W], timeout: 300000 }, { runTests: () => runResult({ exitCode, testResults }) });

beforeEach(() => {
  chatMock.mockReset();
  chatMock.mockResolvedValue(
    JSON.stringify({
      verdict: 'pass',
      summary: 'stubbed review',
      findings: [],
      acCoverage: { assessed: true, covered: ['AC1 does a thing'], notCovered: [], uncertain: [] },
    }),
  );
  spawnSyncMock.mockReset();
  spawnSyncMock.mockImplementation(gitImpl);
  readNoteMock.mockReset();
  readNoteMock.mockImplementation(() => ({
    title: 'A story',
    desc: 'A description',
    content: '# A story\n\n## Acceptance Criteria\n\n- [ ] AC1 does a thing\n',
  }));
  runReviewSpy.mockReset();
  contextRoot = FAKE_ROOT;
});

describe('runObservedTests per-test observations (AC1)', () => {
  it('returns testObservations one per collected assertion in order with duplicates kept, and testRunner, when seenFiles is present', () => {
    const report = {
      testResults: [
        {
          name: W,
          status: 'passed',
          assertionResults: [
            { ancestorTitles: ['widget'], title: 'renders', status: 'passed' },
            { ancestorTitles: ['widget'], title: 'renders', status: 'passed' },
            { ancestorTitles: ['widget'], title: 'saves', status: 'skipped' },
          ],
        },
      ],
    };
    const out = observe(parseVitestJsonReport(report, ADAPTER_ROOT));
    expect(out.seenFiles).toEqual([W]);
    expect(out.testObservations).toEqual([
      { id: `${W} > widget > renders`, status: 'passed' },
      { id: `${W} > widget > renders`, status: 'passed' },
      { id: `${W} > widget > saves`, status: 'skipped' },
    ]);
    expect(out.testRunner).toBe('vitest');
    expect(out).toMatchObject({ exitCode: 0, passed: 1, failed: 0 });
  });

  it('omits testObservations and testRunner when seenFiles is absent, assertions are missing or the runner is not a string', () => {
    const unattributed = observe({
      available: true,
      runner: 'vitest',
      passed: ['widget > orphan'],
      failed: [],
      failing: [],
      error: [],
      assertions: [{ id: 'widget > orphan', status: 'passed' }],
    });
    expect(unattributed).toMatchObject({ passed: 1, failed: 0 });
    expect('seenFiles' in unattributed).toBe(false);
    expect('testObservations' in unattributed).toBe(false);
    expect('testRunner' in unattributed).toBe(false);

    const noAssertions = observe({ available: true, runner: 'vitest', passed: [`${W} > widget > renders`], failed: [], failing: [], error: [] });
    expect(noAssertions.seenFiles).toEqual([W]);
    expect('testObservations' in noAssertions).toBe(false);
    expect('testRunner' in noAssertions).toBe(false);
    expect(Object.keys(noAssertions).sort()).toEqual(['exitCode', 'failed', 'failingFiles', 'passed', 'seenFiles', 'skipped', 'summary']);

    const noRunner = observe({
      available: true,
      passed: [`${W} > widget > renders`],
      failed: [],
      failing: [],
      error: [],
      assertions: [{ id: `${W} > widget > renders`, status: 'passed' }],
    });
    expect(noRunner.seenFiles).toEqual([W]);
    expect('testObservations' in noRunner).toBe(false);
    expect('testRunner' in noRunner).toBe(false);
  });
});

describe('gatherObservedTestEvidence forwards per-test observations (AC2)', () => {
  let roots = [];

  afterEach(() => {
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
    roots = [];
  });

  /** A temp project root whose notes/<STORY_ID>.md lists W in its frontmatter testFiles. */
  function makeRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bound-observations-gate-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'notes', `${STORY_ID}.md`), `---\nid: "${STORY_ID}"\ntestFiles:\n  - ${W}\n---\n\nbody\n`);
    return root;
  }

  const gate = (projectRoot, runner) =>
    runOffRailEnforcementGate({
      projectRoot,
      projectId: 'routekit-shell-core',
      activeSession: { problemId: STORY_ID, branch: 'staging', headCommit: 'abc1234' },
      changedFiles: ['src/feature.mjs'],
      allowedFiles: [],
      gate: 'gate_beta',
      override: null,
      runner,
    });

  it('forwards testObservations reduced to id and status, and testRunner, when the runner returns both', async () => {
    const root = makeRoot();
    await gate(root, () => ({
      passed: 1,
      failed: 0,
      exitCode: 0,
      failingFiles: [],
      seenFiles: [W],
      testObservations: [{ id: `${W} > widget > renders`, status: 'passed', duration: 5 }],
      testRunner: 'vitest',
    }));
    expect(runReviewSpy).toHaveBeenCalledTimes(1);
    const evidence = runReviewSpy.mock.calls[0][0].testEvidence;
    expect(evidence.testObservations).toEqual([{ id: `${W} > widget > renders`, status: 'passed' }]);
    expect(evidence.testRunner).toBe('vitest');
    expect(evidence).toMatchObject({ sha: REVIEWED_SHA, source: 'observed', testPaths: [W], seenFiles: [W] });
  });

  it('forwards neither key when testObservations is not an array or testRunner is not a string', async () => {
    const root = makeRoot();
    await gate(root, () => ({ passed: 1, failed: 0, exitCode: 0, testObservations: 'not-a-list', testRunner: 'vitest' }));
    const notArray = runReviewSpy.mock.calls[0][0].testEvidence;
    runReviewSpy.mockReset();
    await gate(root, () => ({ passed: 1, failed: 0, exitCode: 0, testObservations: [{ id: `${W} > widget > renders`, status: 'passed' }], testRunner: 42 }));
    const notString = runReviewSpy.mock.calls[0][0].testEvidence;
    runReviewSpy.mockReset();
    await gate(root, () => ({ passed: 1, failed: 0, exitCode: 0 }));
    const neither = runReviewSpy.mock.calls[0][0].testEvidence;

    expect(notArray).toMatchObject({ passed: 1, failed: 0, source: 'observed' });
    expect('testObservations' in notArray).toBe(false);
    expect('testRunner' in notArray).toBe(false);
    expect(notString).toMatchObject({ passed: 1, failed: 0, source: 'observed' });
    expect('testObservations' in notString).toBe(false);
    expect('testRunner' in notString).toBe(false);
    expect(neither).toMatchObject({ passed: 1, failed: 0, source: 'observed' });
    expect('testObservations' in neither).toBe(false);
    expect('testRunner' in neither).toBe(false);
  });

  it('drops an observation that is not a plain object with a string id and status at gather time', async () => {
    const root = makeRoot();
    const kept = { id: `${W} > widget > renders`, status: 'passed' };
    await gate(root, () => ({
      passed: 1,
      failed: 0,
      exitCode: 0,
      failingFiles: [],
      seenFiles: [W],
      testObservations: [
        null,
        'not-an-object',
        7,
        [kept],
        { id: 42, status: 'passed' },
        { id: `${W} > widget > other` },
        { status: 'passed' },
        { ...kept, duration: 3 },
      ],
      testRunner: 'vitest',
    }));
    expect(runReviewSpy).toHaveBeenCalledTimes(1);
    const evidence = runReviewSpy.mock.calls[0][0].testEvidence;
    expect(evidence.testObservations).toEqual([kept]);
    expect(evidence.testRunner).toBe('vitest');
    expect(evidence).toMatchObject({ sha: REVIEWED_SHA, source: 'observed', testPaths: [W], seenFiles: [W] });
  });
});
