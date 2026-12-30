/**
 * Tests for backlog.fix.dendron-writes-no-auto-commit.
 *
 * Pin: all five dendron write tools (create_note, edit_note, update_field,
 * fix_frontmatter, mark_implemented) auto-commit their on-disk writes via
 * commitAndEmbedNote. The MCP envelope gains additive fields
 * {writeOk, commitOk, commitError?} composed alongside Story 1's wrote_verbatim.
 *
 * Coverage:
 *  - AC1 (5 handlers commit) — source-grep pins on the handler call sites.
 *  - AC7 envelope shape — source-grep pins on the helper output.
 *  - skipCommit opt-out — source-grep pin.
 *  - Commit-message contract — buildDendronCommitMessage unit tests + regex.
 *  - testReq #18 double-embed guard — source-grep pin on skipEmbed:true.
 *  - commitAndEmbedNote generalization — runtime tests against an isolated repo.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { commitAndEmbedNote } from '../../packages/mcp-rks/src/shared/commit-and-embed-note.mjs';
import { buildDendronCommitMessage } from '../../packages/mcp-rks/src/shared/dendron-commit-message.mjs';
import { readServerSurfaceSource, readToolHandlerSource } from '../_helpers/server-source.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SRC = readServerSurfaceSource();

const COMMIT_MESSAGE_REGEX = /^docs\((research|backlog|canon|notes|memory)\): (create|edit|update|fix|implement) [a-z0-9_.-]+$/;

function initGitRepo(dir) {
  // Unprotected branch: commitAndEmbedNote refuses on getProtectedBranches (main is always
  // protected) — backlog.fix.hook-memory-skill-contradiction.
  spawnSync('git', ['init', '-b', 'feature/dendron-auto-commit'], { cwd: dir, timeout: 10000 });
  spawnSync('git', ['config', 'user.email', 'test@test.com'], { cwd: dir, timeout: 5000 });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir, timeout: 5000 });
  spawnSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: dir, timeout: 5000 });
}

describe('Source-grep pins: AC1 — all 5 handlers wired to commitDendronWriteResult', () => {
  const tools = [
    'dendron_create_note',
    'dendron_edit_note',
    'dendron_update_field',
    'dendron_fix_frontmatter',
    'dendron_mark_implemented',
  ];
  for (const tool of tools) {
    it(`handler ${tool} calls commitDendronWriteResult`, () => {
      // The handler block starts at `if (tool === "<name>")` and we look for
      // a commitDendronWriteResult invocation that names this tool.
      const block = readToolHandlerSource(tool);
      const start = SERVER_SRC.indexOf(block);
      expect(start).toBeGreaterThan(-1);
      expect(block).toMatch(new RegExp(`commitDendronWriteResult\\(\\{\\s*tool:\\s*"${tool}"`));
    });
  }
});

describe('Source-grep pins: AC7 envelope shape via commitDendronWriteResult', () => {
  it('helper sets writeOk: true on success', () => {
    expect(SERVER_SRC).toMatch(/writeOk:\s*true/);
  });
  it('helper sets commitOk based on commitResult.commitOk', () => {
    expect(SERVER_SRC).toMatch(/commitOk:\s*commitResult\.commitOk\s*===\s*true/);
  });
  it('helper sets commitError on commit failure', () => {
    expect(SERVER_SRC).toMatch(/commitError:/);
  });
  it('helper preserves wrote_verbatim through envelope composition', () => {
    // wrote_verbatim is on innerResult from create_note path; spread into merged.
    const helperBlock = SERVER_SRC.slice(
      SERVER_SRC.indexOf('async function commitDendronWriteResult'),
      SERVER_SRC.indexOf('async function commitDendronWriteResult') + 4000,
    );
    expect(helperBlock).toMatch(/\.\.\.innerResult/);
  });
});

describe('Source-grep pins: testReq #18 — skipEmbed:true on wrapped writes', () => {
  it('dendron_create_note no-schema path passes skipEmbed:true when commit will happen', () => {
    const block = readToolHandlerSource('dendron_create_note');
    expect(block).toMatch(/writeNoteRaw\([^)]+,\s*formatWithFrontmatter\(generated,\s*bodyContent\),\s*\{\s*skipEmbed:\s*true\s*\}\s*\)/);
  });

  it('dendron_fix_frontmatter passes skipEmbed:true when commit will happen', () => {
    const block = readToolHandlerSource('dendron_fix_frontmatter');
    expect(block).toMatch(/skipEmbed:\s*true/);
  });

  it('dendron_edit_note passes skipEmbed:true when commit will happen', () => {
    const block = readToolHandlerSource('dendron_edit_note');
    expect(block).toMatch(/skipEmbed:\s*true/);
  });

  it('dendron_update_field passes writeOptions with skipEmbed when commit will happen', () => {
    const block = readToolHandlerSource('dendron_update_field');
    expect(block).toMatch(/skipEmbed:\s*true/);
  });
});

describe('Source-grep pins: skipCommit opt-out', () => {
  for (const tool of ['dendron_create_note', 'dendron_edit_note', 'dendron_update_field', 'dendron_fix_frontmatter', 'dendron_mark_implemented']) {
    it(`${tool} reads cleanArgs.skipCommit`, () => {
      const block = readToolHandlerSource(tool);
      expect(block).toMatch(/cleanArgs\.skipCommit\s*===\s*true/);
    });
  }
});

describe('Source-grep pins: commit message factory', () => {
  it('buildDendronCommitMessage maps scopes and actions', () => {
    expect(SERVER_SRC).toMatch(/import\s*\{\s*buildDendronCommitMessage\s*\}\s*from\s*["']\.\/shared\/dendron-commit-message\.mjs["']/);
    expect(SERVER_SRC).not.toMatch(/function\s+buildDendronCommitMessage\s*\(/);
    expect(buildDendronCommitMessage('dendron_create_note', 'research.x')).toBe('docs(research): create research.x');
    expect(buildDendronCommitMessage('dendron_edit_note', 'backlog.feat.y')).toBe('docs(backlog): edit backlog.feat.y');
    expect(buildDendronCommitMessage('dendron_update_field', 'canon.z')).toBe('docs(canon): update canon.z');
    expect(buildDendronCommitMessage('dendron_fix_frontmatter', 'memories.m')).toBe('docs(memory): fix memories.m');
    expect(buildDendronCommitMessage('dendron_mark_implemented', 'design.arch.qa-probe')).toBe('docs(notes): implement design.arch.qa-probe');
    expect(buildDendronCommitMessage('some_other_tool', 'research.x')).toBe('docs(research): update research.x');
  });
});

describe('commitAndEmbedNote — general form runtime', () => {
  let tmpRoot;
  let notesDir;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), 'rks-auto-commit-'));
    notesDir = path.join(tmpRoot, 'notes');
    mkdirSync(notesDir, { recursive: true });
    initGitRepo(tmpRoot);
  });

  afterEach(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('rejects if notePath missing', async () => {
    const result = await commitAndEmbedNote({ projectRoot: tmpRoot, commitMessage: 'docs(notes): create foo' });
    expect(result.ok).toBe(false);
    expect(result.writeOk).toBe(false);
    expect(result.commitOk).toBe(false);
  });

  it('rejects if commitMessage missing', async () => {
    const result = await commitAndEmbedNote({ projectRoot: tmpRoot, notePath: 'notes/foo.md' });
    expect(result.ok).toBe(false);
    expect(result.commitError).toMatch(/commitMessage/);
  });

  it('commits a staged file and returns commitId', async () => {
    const relPath = 'notes/foo.md';
    fs.writeFileSync(path.join(tmpRoot, relPath), '---\nid: foo\n---\nbody\n', 'utf8');

    const result = await commitAndEmbedNote({
      projectRoot: tmpRoot,
      notePath: relPath,
      commitMessage: 'docs(notes): create foo',
      skipEmbed: true,
    });
    expect(result.ok).toBe(true);
    expect(result.writeOk).toBe(true);
    expect(result.commitOk).toBe(true);
    expect(result.commitId).toMatch(/^[0-9a-f]{40}$/);

    // Working tree should be clean for that file.
    const status = execSync(`git status --porcelain -- ${JSON.stringify(relPath)}`, { cwd: tmpRoot, encoding: 'utf8' }).trim();
    expect(status).toBe('');
  });

  it('is idempotent when nothing is staged (no empty commit)', async () => {
    // First create and commit a file so subsequent calls are no-ops.
    const relPath = 'notes/idem.md';
    fs.writeFileSync(path.join(tmpRoot, relPath), 'content\n', 'utf8');
    await commitAndEmbedNote({ projectRoot: tmpRoot, notePath: relPath, commitMessage: 'docs(notes): create idem', skipEmbed: true });

    const headBefore = execSync('git rev-parse HEAD', { cwd: tmpRoot, encoding: 'utf8' }).trim();
    // Second call with no file changes — should be no-op.
    const result = await commitAndEmbedNote({
      projectRoot: tmpRoot,
      notePath: relPath,
      commitMessage: 'docs(notes): create idem',
      skipEmbed: true,
    });
    expect(result.ok).toBe(true);
    expect(result.commitOk).toBe(false);
    expect(result.idempotent).toBe(true);
    const headAfter = execSync('git rev-parse HEAD', { cwd: tmpRoot, encoding: 'utf8' }).trim();
    expect(headBefore).toBe(headAfter);
  });

  it('skipCommit returns early without staging', async () => {
    const relPath = 'notes/bar.md';
    fs.writeFileSync(path.join(tmpRoot, relPath), 'untracked\n', 'utf8');

    const result = await commitAndEmbedNote({
      projectRoot: tmpRoot,
      notePath: relPath,
      commitMessage: 'docs(notes): create bar',
      skipCommit: true,
    });
    expect(result.ok).toBe(true);
    expect(result.writeOk).toBe(true);
    expect(result.commitOk).toBe(false);
    expect(result.skipped).toBe(true);

    // File should remain untracked.
    const status = execSync(`git status --porcelain -- ${JSON.stringify(relPath)}`, { cwd: tmpRoot, encoding: 'utf8' }).trim();
    expect(status).toMatch(/^\?\?/);
  });

  it('legacy memory form still routes via slug detection (backward-compat source-grep)', () => {
    // Behavioral test for the legacy form lives in commit-and-embed-note.test.mjs
    // (uses vi.mock for runRagEmbed). Here we just pin the dispatcher detection
    // so we don't regress backward-compat by removing the legacy branch.
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/mcp-rks/src/shared/commit-and-embed-note.mjs'),
      'utf8',
    );
    expect(src).toMatch(/args\.slug\s*!==\s*undefined/);
    expect(src).toMatch(/commitAndEmbedNoteLegacyMemory\(args\)/);
    expect(src).toMatch(/async function commitAndEmbedNoteLegacyMemory/);
  });
});

describe('Commit-message contract regex (testReq #6)', () => {
  it('docs(research): create research.X passes', () => {
    expect('docs(research): create research.2026.05.28.foo').toMatch(COMMIT_MESSAGE_REGEX);
  });
  it('docs(backlog): edit backlog.X passes', () => {
    expect('docs(backlog): edit backlog.fix.bar').toMatch(COMMIT_MESSAGE_REGEX);
  });
  it('docs(canon): update canon.X passes', () => {
    expect('docs(canon): update canon.architecture').toMatch(COMMIT_MESSAGE_REGEX);
  });
  it('docs(memory): create memories.X passes', () => {
    expect('docs(memory): create memories.user-pref').toMatch(COMMIT_MESSAGE_REGEX);
  });
  it('docs(notes): fix notes.X passes', () => {
    expect('docs(notes): fix notes.scratch').toMatch(COMMIT_MESSAGE_REGEX);
  });
  it('generic "update note" does NOT pass', () => {
    expect('update note').not.toMatch(COMMIT_MESSAGE_REGEX);
  });
  it('docs(other) with non-matching scope does NOT pass', () => {
    expect('docs(other): create foo').not.toMatch(COMMIT_MESSAGE_REGEX);
  });
});

// ── backlog.fix.dendron-array-field-write-destroys-unread-entries ────────────
//
// The library half of the guard is unit-tested elsewhere. What can only be proven HERE
// is that the acknowledgement is reachable by an MCP caller end to end: a zod object
// strips unknown keys, so a flag declared nowhere would die at parse time while every
// library-level test stayed green. These drive the real tool over InMemoryTransport
// against a temp project root, so nothing touches this repository's own vault.

describe('dendron_update_field through the real tool — array-shrink guard', () => {
  let root;
  const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
  const STORY = 'backlog.feat.guard-fixture';

  function seedNote() {
    fs.writeFileSync(
      path.join(root, 'notes', `${STORY}.md`),
      '---\nid: "' + STORY + '"\ntitle: "F"\ncreated: 1\nupdated: 2\ntestFiles:\n  - a\n  - b\n  - c\n---\n\nbody\n',
      'utf8',
    );
  }

  function readTestFiles() {
    const raw = fs.readFileSync(path.join(root, 'notes', `${STORY}.md`), 'utf8');
    return raw.split('\n').filter((l) => /^ {2}- /.test(l)).map((l) => l.slice(4).trim());
  }

  // backlog.fix.test-suite-takes-real-governor-tokens: each call carries a real open-flow session
  // issued in this process by createSession and runs with the token gate armed (NODE_ENV=production,
  // RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) under a temp HOME (HOME, USERPROFILE and
  // XDG_CONFIG_HOME); the env is restored, the temp HOME removed and the session ended after it.
  const ARMED_GATE_KEYS = ['NODE_ENV', 'RKS_TEST_MODE', 'RKS_SKIP_PREFLIGHT', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'RKS_REGISTRY_PATH'];
  async function withArmedGate(fn) {
    const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
    const gateHome = mkdtempSync(path.join(tmpdir(), 'armed-gate-home-'));
    process.env.NODE_ENV = 'production';
    delete process.env.RKS_TEST_MODE;
    delete process.env.RKS_SKIP_PREFLIGHT;
    process.env.HOME = gateHome;
    process.env.USERPROFILE = gateHome;
    process.env.XDG_CONFIG_HOME = path.join(gateHome, '.config');
    // A temp project registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl.
    process.env.RKS_REGISTRY_PATH = path.join(gateHome, 'registry.jsonl');
    try {
      return await fn();
    } finally {
      for (const k of ARMED_GATE_KEYS) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      rmSync(gateHome, { recursive: true, force: true });
    }
  }

  async function callTool(args) {
    const { createServer } = await import('../../packages/mcp-rks/src/server.mjs');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = createServer();
    const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const { createSession, endSession } = await import('../../packages/mcp-rks/src/shared/governor-token.mjs');
      const { token } = createSession({ projectId: 'lane-fixture', flowType: 'open' });
      let r;
      try {
        r = await withArmedGate(() =>
          client.callTool({ name: 'dendron_update_field', arguments: { skipCommit: true, _governorToken: token, ...args } }),
        );
      } finally {
        endSession(token);
      }
      return JSON.parse(r?.content?.[0]?.text ?? '{}');
    } finally {
      await client.close();
    }
  }

  async function listUpdateFieldTool() {
    const { createServer } = await import('../../packages/mcp-rks/src/server.mjs');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = createServer();
    const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const { tools } = await client.listTools();
      return tools.find((t) => t.name === 'dendron_update_field');
    } finally {
      await client.close();
    }
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'rks-array-guard-'));
    mkdirSync(path.join(root, 'notes'), { recursive: true });
    // A real project root (no lanes key); a non-project root is read-only
    // (backlog.feat.mcp-boot-root-validity.non-project-root-fails-closed).
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "lane-fixture" }));
    process.env.ROUTEKIT_PROJECT_ROOT = root;
    seedNote();
  });

  afterEach(() => {
    if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
    else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  it('refuses a shrinking write and reports writeOk false and commitOk false', async () => {
    const res = await callTool({ filename: STORY, field: 'testFiles', value: ['a'] });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('array_entries_removed');
    expect(res.beforeCount).toBe(3);
    expect(res.afterCount).toBe(1);
    expect(res.removed).toEqual(['b', 'c']);
    // The envelope short-circuits on a false inner ok, so neither may read true.
    expect(res.writeOk).toBe(false);
    expect(res.commitOk).toBe(false);
    expect(readTestFiles()).toEqual(['a', 'b', 'c']);
  });

  it('ACKNOWLEDGEMENT SURVIVES THE ZOD PARSE — the identical call proceeds when it is set', async () => {
    // This is the whole point of declaring the flag rather than reading it off raw args.
    const refused = await callTool({ filename: STORY, field: 'testFiles', value: ['a'] });
    expect(refused.ok).toBe(false);

    const permitted = await callTool({ filename: STORY, field: 'testFiles', value: ['a'], acknowledgeRemoval: true });
    expect(permitted.ok).toBe(true);
    expect(permitted.beforeCount).toBe(3);
    expect(permitted.afterCount).toBe(1);
    expect(permitted.removed).toEqual(['b', 'c']);
    expect(readTestFiles()).toEqual(['a']);
  });

  it('is DISCOVERABLE — the advertised inputSchema declares the property and does not require it', async () => {
    const tool = await listUpdateFieldTool();
    expect(tool.inputSchema.properties).toHaveProperty('acknowledgeRemoval');
    expect(tool.inputSchema.properties.acknowledgeRemoval.type).toBe('boolean');
    // Optional on both declared sides, so the symmetric zod-versus-advertised parity
    // check in mcp-schema-drift-guard.spec.mjs reports no drift for this tool.
    expect([...tool.inputSchema.required].sort()).toEqual(['field', 'filename', 'value']);
  });

  it('reports the delta on an ordinary growing write too', async () => {
    const res = await callTool({ filename: STORY, field: 'testFiles', value: ['a', 'b', 'c', 'd'] });
    expect(res.ok).toBe(true);
    expect(res.beforeCount).toBe(3);
    expect(res.afterCount).toBe(4);
    expect(res.removed).toEqual([]);
  });
});
