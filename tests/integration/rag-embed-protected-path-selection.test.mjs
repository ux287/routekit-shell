/**
 * backlog.fix.rag-embed-refuses-secret-bearing-paths: the embedder never selects a secret-bearing
 * path, in a full walk, a custom code glob, incremental literal paths, through a symlink, or as a
 * note. Fixtures live in temp directories under os.tmpdir() and hold made-up words only. Stub
 * embeddings; real LanceDB inside the temp directory.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative, sep } from 'node:path';
import { connect } from '@lancedb/lancedb';

const ENV_KEYS = [
  'ROUTEKIT_RAG_EMBEDDINGS_MODE',
  'RKS_RAG_EMBEDDINGS_MODE',
  'ROUTEKIT_PROJECT_ROOT',
  'RKS_CODE_GLOB',
  'ROUTEKIT_CODE_GLOB',
  'RKS_RAG_CODE_GLOB',
  'RKS_RAG_SCOPE_MODE',
  'ROUTEKIT_RAG_SCOPE_MODE',
  'RKS_RAG_RESET',
  'ROUTEKIT_RAG_RESET',
];
const FILLER = 'placeholder words for a fixture file\n';
const NOTE_BODY = (title) => '---\ntitle: ' + title + '\n---\n\n' + title + ' body words\n';
const CATCH_ALL = ['**/*'];
const NON_DOT_PROTECTED = [
  'certs/server.pem',
  'keys/a.key',
  'config/credentials.json',
  'config/database.yml',
  'secrets/x.txt',
  'credentials/x.txt',
  'credentials.txt',
];
const DOT_PROTECTED = ['.mcp.json', '.env', '.env.local', '.npmrc', '.dev.vars', '.aws/config', '.ssh/id_test'];
const CUSTOM_GLOBS = ['.mcp.json', '.env', '.env.local', '.npmrc', '.dev.vars', '.aws/**', '.ssh/**', 'src/a.mjs'];

const saved = {};
let mod;
const dirs = [];

function makeDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeTree(files) {
  const root = makeDir('rks-protected-select-');
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  return root;
}

function makeSymlinkTree() {
  const outside = makeDir('rks-protected-outside-');
  mkdirSync(join(outside, '.ssh'), { recursive: true });
  writeFileSync(join(outside, '.ssh', 'id_test'), FILLER, 'utf8');
  const root = makeTree(filled(['secrets/x.txt', 'src/plain.txt']));
  symlinkSync(join(root, 'secrets', 'x.txt'), join(root, 'src', 'config.txt'));
  symlinkSync(join(outside, '.ssh', 'id_test'), join(root, 'src', 'outside.txt'));
  symlinkSync(join(root, 'src', 'plain.txt'), join(root, 'src', 'plain-link.txt'));
  return root;
}

const filled = (rels) => Object.fromEntries(rels.map((rel) => [rel, FILLER]));
const toRel = (root, absPaths) => absPaths.map((p) => relative(root, p).split(sep).join('/')).sort();
const dbPath = (root) => join(root, '.rks', 'rag', 'fixture.lancedb');
const runEmbed = (root, files) =>
  mod.embed({ projectRoot: root, vault: join(root, 'notes'), glob: '**/*', db: dbPath(root), ...(files ? { files } : {}) });
const outcomesFor = (res, rel) => (res.fileOutcomes || []).filter((o) => o.file === rel);

async function rowPaths(root) {
  const db = await connect(dbPath(root));
  if (!(await db.tableNames()).includes('embeddings')) return [];
  const table = await db.openTable('embeddings');
  return (await table.query().toArray()).map((r) => r.path);
}

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  // EMBEDDINGS_MODE is read at module load, so the env must be set BEFORE the dynamic import.
  process.env.ROUTEKIT_RAG_EMBEDDINGS_MODE = 'stub';
  process.env.RKS_RAG_EMBEDDINGS_MODE = 'stub';
  mod = await import('../../packages/rag/src/embed.mjs');
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('embed selection refuses secret-bearing paths', { timeout: 120_000 }, () => {
  it('AC4 a full walk with the default globs returns only the ordinary files', async () => {
    const root = makeTree(filled([...NON_DOT_PROTECTED, 'src/a.mjs', 'src/b.mjs']));
    const got = await mod.resolveCodeFileSet({ projectRoot: root, codeGlobs: CATCH_ALL, ignore: mod.RAG_CODE_IGNORE_DEFAULTS });
    expect(toRel(root, got)).toEqual(['src/a.mjs', 'src/b.mjs']);
  });

  it('AC4 listRagCodeEmbedCandidates returns only the ordinary files', async () => {
    const root = makeTree(filled([...NON_DOT_PROTECTED, 'src/a.mjs', 'src/b.mjs']));
    const got = await mod.listRagCodeEmbedCandidates({ projectRoot: root });
    expect(got.map((p) => p.split(sep).join('/'))).toEqual(['src/a.mjs', 'src/b.mjs']);
  });

  it('AC5 a custom code glob naming protected dot files admits only the ordinary file in a full walk', async () => {
    const root = makeTree(filled([...DOT_PROTECTED, 'src/a.mjs']));
    const got = await mod.resolveCodeFileSet({ projectRoot: root, codeGlobs: CUSTOM_GLOBS, ignore: mod.RAG_CODE_IGNORE_DEFAULTS });
    expect(toRel(root, got)).toEqual(['src/a.mjs']);
  });

  it('AC5 a custom code glob naming protected dot files admits only the ordinary file when they are passed as incrementalFiles', async () => {
    const root = makeTree(filled([...DOT_PROTECTED, 'src/a.mjs']));
    const incrementalFiles = [...DOT_PROTECTED, 'src/a.mjs'].map((rel) => join(root, rel));
    const got = await mod.resolveCodeFileSet({
      projectRoot: root,
      codeGlobs: CUSTOM_GLOBS,
      ignore: mod.RAG_CODE_IGNORE_DEFAULTS,
      incrementalFiles,
    });
    expect(toRel(root, got)).toEqual(['src/a.mjs']);
  });

  it('AC6 incremental literal paths to protected files are never embedded and each records protected-path', async () => {
    const requestedProtected = ['.mcp.json', '.env.local', 'certs/server.pem'];
    const root = makeTree({ ...filled([...requestedProtected, 'src/a.mjs']), 'notes/kept.md': NOTE_BODY('kept') });
    const res = await runEmbed(root, [...requestedProtected, 'src/a.mjs', 'src/missing.mjs']);
    expect(res.ok).toBe(true);
    expect(outcomesFor(res, 'src/a.mjs')).toEqual([{ file: 'src/a.mjs', embedded: true, reason: null }]);
    expect(requestedProtected.map((rel) => outcomesFor(res, rel))).toEqual(
      requestedProtected.map((rel) => [{ file: rel, embedded: false, reason: 'protected-path' }]),
    );
    expect(outcomesFor(res, 'src/missing.mjs')).toEqual([{ file: 'src/missing.mjs', embedded: false, reason: 'not-selected' }]);
    const paths = await rowPaths(root);
    expect(paths).toContain('src/a.mjs');
    expect(paths.filter((p) => requestedProtected.includes(p))).toEqual([]);
  });

  it('AC7 a full walk excludes ordinary-named symlinks to protected files and keeps a symlink to an ordinary file', async () => {
    const root = makeSymlinkTree();
    const got = await mod.resolveCodeFileSet({ projectRoot: root, codeGlobs: CATCH_ALL, ignore: mod.RAG_CODE_IGNORE_DEFAULTS });
    expect(toRel(root, got)).toEqual(['src/plain-link.txt', 'src/plain.txt']);
  });

  it('AC7 an incremental selection excludes the same symlinks and keeps the symlink to an ordinary file', async () => {
    const root = makeSymlinkTree();
    const incrementalFiles = ['src/config.txt', 'src/outside.txt', 'src/plain-link.txt'].map((rel) => join(root, rel));
    const got = await mod.resolveCodeFileSet({
      projectRoot: root,
      codeGlobs: CATCH_ALL,
      ignore: mod.RAG_CODE_IGNORE_DEFAULTS,
      incrementalFiles,
    });
    expect(toRel(root, got)).toEqual(['src/plain-link.txt']);
  });

  it('AC8 a full walk does not embed a note whose path the rule refuses and embeds an ordinary note', async () => {
    const root = makeTree({
      'notes/credentials.alpha.md': NOTE_BODY('refused'),
      'notes/backlog.alpha.md': NOTE_BODY('alpha'),
      'src/a.mjs': FILLER,
    });
    const res = await runEmbed(root);
    expect(res.ok).toBe(true);
    expect(outcomesFor(res, 'notes/backlog.alpha.md')).toEqual([{ file: 'notes/backlog.alpha.md', embedded: true, reason: null }]);
    expect(outcomesFor(res, 'notes/credentials.alpha.md').filter((o) => o.embedded)).toEqual([]);
    const paths = await rowPaths(root);
    expect(paths.some((p) => p.includes('backlog.alpha'))).toBe(true);
    expect(paths.filter((p) => p.includes('credentials.alpha'))).toEqual([]);
  });

  it('AC8 an incremental run does not embed a requested refused note and embeds a requested ordinary note', async () => {
    const root = makeTree({
      'notes/credentials.alpha.md': NOTE_BODY('refused'),
      'notes/backlog.alpha.md': NOTE_BODY('alpha'),
      'src/a.mjs': FILLER,
    });
    const res = await runEmbed(root, ['notes/credentials.alpha.md', 'notes/backlog.alpha.md']);
    expect(res.ok).toBe(true);
    expect(outcomesFor(res, 'notes/backlog.alpha.md')).toEqual([{ file: 'notes/backlog.alpha.md', embedded: true, reason: null }]);
    expect(outcomesFor(res, 'notes/credentials.alpha.md').filter((o) => o.embedded)).toEqual([]);
    const paths = await rowPaths(root);
    expect(paths.some((p) => p.includes('backlog.alpha'))).toBe(true);
    expect(paths.filter((p) => p.includes('credentials.alpha'))).toEqual([]);
  });
});
