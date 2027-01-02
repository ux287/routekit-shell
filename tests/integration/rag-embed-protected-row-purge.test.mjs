/**
 * backlog.fix.rag-embed-refuses-secret-bearing-paths: rows an earlier run wrote for a
 * secret-bearing path are purged on every run, protected manifest keys are dropped, and the purge
 * fails closed.
 *
 * Stub embeddings only. LanceDB is the real module in a temp directory under os.tmpdir(), wrapped to
 * record delete calls and to inject failures into the purge's path scan and delete. Protected rows
 * are seeded by renaming the stored path of rows an ordinary file produced, so no protected file is
 * ever written. Fixture contents are made-up words.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spy = vi.hoisted(() => ({
  failScan: false,
  shortScan: false,
  failProtectedDelete: false,
  noopProtectedDelete: false,
  pathScans: 0,
  deleteCalls: [],
}));

vi.mock('@lancedb/lancedb', async (importOriginal) => {
  const actual = await importOriginal();
  const isPathOnly = (cols) => Array.isArray(cols) && cols.length === 1 && cols[0] === 'path';
  const wrapQuery = (query, pathOnly) =>
    new Proxy(query, {
      get(target, key) {
        if (key === 'select') {
          return (cols) => wrapQuery(target.select(cols), isPathOnly(cols));
        }
        if (key === 'toArray') {
          return async () => {
            if (pathOnly) {
              spy.pathScans += 1;
              if (spy.failScan) throw new Error('injected path scan failure');
            }
            const rows = await target.toArray();
            return pathOnly && spy.shortScan ? rows.slice(1) : rows;
          };
        }
        const v = Reflect.get(target, key, target);
        if (typeof v !== 'function') return v;
        return (...args) => {
          const out = v.apply(target, args);
          return out && typeof out.toArray === 'function' ? wrapQuery(out, pathOnly) : out;
        };
      },
    });
  const wrapTable = (table) =>
    new Proxy(table, {
      get(target, key) {
        if (key === 'delete') {
          return async (predicate) => {
            spy.deleteCalls.push(predicate);
            if (spy.failProtectedDelete && String(predicate).includes("'.mcp.json'")) {
              throw new Error('injected purge delete failure');
            }
            // A delete that resolves but removes nothing: the purge must observe that by re-scanning.
            if (spy.noopProtectedDelete && String(predicate).includes("'.mcp.json'")) {
              return undefined;
            }
            return target.delete(predicate);
          };
        }
        if (key === 'query') return () => wrapQuery(target.query(), false);
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  const wrapDb = (db) =>
    new Proxy(db, {
      get(target, key) {
        const v = Reflect.get(target, key, target);
        if (key === 'openTable' || key === 'createTable') {
          return async (...args) => wrapTable(await v.apply(target, args));
        }
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  return {
    ...actual,
    connect: async (...args) => wrapDb(await actual.connect(...args)),
  };
});

const { connect } = await import('@lancedb/lancedb');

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
const SEED_RENAMES = [
  ['src/seed-a.mjs', '.mcp.json'],
  ['src/seed-b.mjs', 'certs/server.pem'],
  ['src/seed-c.mjs', 'secrets/x.txt'],
];
const PROTECTED = SEED_RENAMES.map(([, to]) => to);

const saved = {};
let embed;
let fixtures = [];

const dbPath = (root) => join(root, '.rks', 'rag', 'fixture.lancedb');
const manifestPath = (root) => join(root, '.rks', 'rag', 'embed-manifest.json');
const readManifestText = (root) => readFileSync(manifestPath(root), 'utf8');
const readHashes = (root) => JSON.parse(readManifestText(root)).hashes;
const runEmbed = (root, files) =>
  embed({ projectRoot: root, vault: join(root, 'notes'), glob: '**/*', db: dbPath(root), ...(files ? { files } : {}) });

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), 'rks-protected-purge-'));
  fixtures.push(root);
  mkdirSync(join(root, 'notes'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'notes', 'backlog.alpha.md'), '# alpha\n\nalpha body words\n', 'utf8');
  writeFileSync(join(root, 'src', 'one.mjs'), 'export const one = 1;\n', 'utf8');
  writeFileSync(join(root, 'src', 'seed-a.mjs'), 'export const seedA = "alpha words";\n', 'utf8');
  writeFileSync(join(root, 'src', 'seed-b.mjs'), 'export const seedB = "beta words";\n', 'utf8');
  writeFileSync(join(root, 'src', 'seed-c.mjs'), 'export const seedC = "gamma words";\n', 'utf8');
  return root;
}

// embed() may report a failure by returning ok:false or by rejecting; both are "not ok: true".
async function settle(promise) {
  try {
    return await promise;
  } catch (err) {
    return { ok: false, thrown: err };
  }
}

async function allRows(root) {
  const db = await connect(dbPath(root));
  const table = await db.openTable('embeddings');
  return table.query().toArray();
}

async function seedProtectedRows(root) {
  const db = await connect(dbPath(root));
  const table = await db.openTable('embeddings');
  for (const [from, to] of SEED_RENAMES) {
    await table.update({ where: "path = '" + from + "'", values: { path: to } });
  }
}

async function seededProject() {
  const root = makeProject();
  const first = await runEmbed(root);
  if (first.ok !== true) throw new Error('setup embed failed: ' + String(first.error));
  await seedProtectedRows(root);
  return root;
}

const protectedPresent = (rows) => Array.from(new Set(rows.map((r) => r.path).filter((p) => PROTECTED.includes(p)))).sort();
const ordinaryIds = (rows) => rows.filter((r) => !PROTECTED.includes(r.path)).map((r) => r.id).sort();
const ordinaryPaths = (rows) => Array.from(new Set(rows.map((r) => r.path).filter((p) => !PROTECTED.includes(p)))).sort();
const namesMcp = (predicate) => String(predicate).includes("'.mcp.json'");

function resetSpy() {
  spy.failScan = false;
  spy.shortScan = false;
  spy.failProtectedDelete = false;
  spy.noopProtectedDelete = false;
  spy.pathScans = 0;
  spy.deleteCalls = [];
}

function injectProtectedKey(root) {
  const manifest = JSON.parse(readManifestText(root));
  manifest.hashes['certs/old.pem'] = 'made-up-hash';
  writeFileSync(manifestPath(root), JSON.stringify(manifest, null, 2), 'utf8');
}

async function failingRun(root, point, write) {
  const before = readManifestText(root);
  if (write) writeFileSync(join(root, 'src', 'one.mjs'), 'export const one = 222;\n', 'utf8');
  resetSpy();
  if (point === 'scan') spy.failScan = true;
  if (point === 'short') spy.shortScan = true;
  if (point === 'delete') spy.failProtectedDelete = true;
  if (point === 'noop') spy.noopProtectedDelete = true;
  const result = await settle(runEmbed(root));
  const observed = { pathScans: spy.pathScans, deleteCalls: [...spy.deleteCalls] };
  resetSpy();
  return { result, before, after: readManifestText(root), observed };
}

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  // EMBEDDINGS_MODE is read at module load, so the env must be set BEFORE the dynamic import.
  process.env.ROUTEKIT_RAG_EMBEDDINGS_MODE = 'stub';
  process.env.RKS_RAG_EMBEDDINGS_MODE = 'stub';
  ({ embed } = await import('../../packages/rag/src/embed.mjs'));
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterEach(() => {
  resetSpy();
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
  fixtures = [];
});

describe('protected-row purge', { timeout: 120_000 }, () => {
  it('AC9 a no-change run purges every seeded protected row and keeps every ordinary row', async () => {
    const root = await seededProject();
    const seeded = await allRows(root);
    expect(protectedPresent(seeded)).toEqual([...PROTECTED].sort());
    const idsBefore = ordinaryIds(seeded);
    expect(idsBefore.length).toBeGreaterThan(0);
    resetSpy();
    const res = await runEmbed(root);
    expect(res.ok).toBe(true);
    expect(res.reason).toBe('no-changes');
    expect(res.protectedPathsPurged).toBe(3);
    const after = await allRows(root);
    expect(protectedPresent(after)).toEqual([]);
    expect(ordinaryIds(after)).toEqual(idsBefore);
  });

  it('AC9 a run that writes new rows purges every seeded protected row and keeps every ordinary path', async () => {
    const root = await seededProject();
    const seeded = await allRows(root);
    expect(protectedPresent(seeded)).toEqual([...PROTECTED].sort());
    const pathsBefore = ordinaryPaths(seeded);
    writeFileSync(join(root, 'src', 'one.mjs'), 'export const one = 111;\n', 'utf8');
    resetSpy();
    const res = await runEmbed(root);
    expect(res.ok).toBe(true);
    expect(res.reason).not.toBe('no-changes');
    expect(res.protectedPathsPurged).toBe(3);
    const after = await allRows(root);
    expect(protectedPresent(after)).toEqual([]);
    expect(ordinaryPaths(after)).toEqual(pathsBefore);
  });

  it('AC9 with no protected row a no-change run sends no delete and reports protectedPathsPurged 0', async () => {
    const root = makeProject();
    expect((await runEmbed(root)).ok).toBe(true);
    resetSpy();
    const res = await runEmbed(root);
    expect(res.ok).toBe(true);
    expect(res.reason).toBe('no-changes');
    expect(res.protectedPathsPurged).toBe(0);
    expect(spy.deleteCalls).toEqual([]);
    expect(spy.pathScans).toBeGreaterThan(0);
  });

  it('AC9 with no protected row a write run sends deletes only for its own changed path', async () => {
    const root = makeProject();
    expect((await runEmbed(root)).ok).toBe(true);
    writeFileSync(join(root, 'src', 'one.mjs'), 'export const one = 111;\n', 'utf8');
    resetSpy();
    const res = await runEmbed(root);
    expect(res.ok).toBe(true);
    expect(res.protectedPathsPurged).toBe(0);
    expect(spy.deleteCalls.filter((p) => !String(p).includes("'src/one.mjs'"))).toEqual([]);
    expect(spy.pathScans).toBeGreaterThan(0);
  });

  it('AC9 a bounded no-change run drops a protected key the prior manifest listed', async () => {
    const root = makeProject();
    expect((await runEmbed(root)).ok).toBe(true);
    injectProtectedKey(root);
    expect(readHashes(root)['certs/old.pem']).toBe('made-up-hash');
    const res = await runEmbed(root, ['src/one.mjs']);
    expect(res.ok).toBe(true);
    expect(res.reason).toBe('no-changes');
    const hashes = readHashes(root);
    expect(hashes['certs/old.pem']).toBeUndefined();
    expect(hashes['src/one.mjs']).toBeDefined();
    expect(hashes['src/seed-a.mjs']).toBeDefined();
  });

  it('AC9 a bounded write run drops a protected key the prior manifest listed', async () => {
    const root = makeProject();
    expect((await runEmbed(root)).ok).toBe(true);
    injectProtectedKey(root);
    expect(readHashes(root)['certs/old.pem']).toBe('made-up-hash');
    writeFileSync(join(root, 'src', 'one.mjs'), 'export const one = 111;\n', 'utf8');
    const res = await runEmbed(root, ['src/one.mjs']);
    expect(res.ok).toBe(true);
    expect(res.reason).not.toBe('no-changes');
    const hashes = readHashes(root);
    expect(hashes['certs/old.pem']).toBeUndefined();
    expect(hashes['src/one.mjs']).toBeDefined();
    expect(hashes['src/seed-a.mjs']).toBeDefined();
  });

  it('AC9 the table-pruned return of a reset run reports protectedPathsPurged 0 and saves no protected key', async () => {
    const root = await seededProject();
    injectProtectedKey(root);
    expect(readHashes(root)['certs/old.pem']).toBe('made-up-hash');
    rmSync(join(root, 'src'), { recursive: true, force: true });
    rmSync(join(root, 'notes', 'backlog.alpha.md'), { force: true });
    resetSpy();
    process.env.RKS_RAG_RESET = '1';
    let res;
    try {
      res = await runEmbed(root);
    } finally {
      delete process.env.RKS_RAG_RESET;
    }
    expect(res.ok).toBe(true);
    expect(res.indexed).toBe(0);
    expect(res.corpusRowTotal).toBe(0);
    expect(res.protectedPathsPurged).toBe(0);
    expect(spy.pathScans).toBe(0);
    const db = await connect(dbPath(root));
    expect(await db.tableNames()).not.toContain('embeddings');
    const hashes = readHashes(root);
    expect(hashes['certs/old.pem']).toBeUndefined();
    expect(Object.keys(hashes).filter((p) => PROTECTED.includes(p))).toEqual([]);
  });

  it('AC10 a throwing purge scan on the no-change path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'scan', false);
    expect(run.observed.pathScans).toBeGreaterThan(0);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
  });

  it('AC10 a throwing purge scan on the write path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'scan', true);
    expect(run.observed.pathScans).toBeGreaterThan(0);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
  });

  it('AC10 a throwing purge delete on the no-change path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'delete', false);
    expect(run.observed.deleteCalls.some(namesMcp)).toBe(true);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
  });

  it('AC10 a throwing purge delete on the write path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'delete', true);
    expect(run.observed.deleteCalls.some(namesMcp)).toBe(true);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
  });

  it('AC10 a short purge scan on the no-change path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'short', false);
    expect(run.observed.pathScans).toBeGreaterThan(0);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
  });

  it('AC10 a short purge scan on the write path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'short', true);
    expect(run.observed.pathScans).toBeGreaterThan(0);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
  });

  it('AC10 a purge delete that removes nothing on the no-change path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'noop', false);
    expect(run.observed.deleteCalls.some(namesMcp)).toBe(true);
    expect(run.observed.pathScans).toBeGreaterThanOrEqual(2);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
    expect(protectedPresent(await allRows(root))).toContain('.mcp.json');
  });

  it('AC10 a purge delete that removes nothing on the write path returns ok false and leaves the manifest byte-identical', async () => {
    const root = await seededProject();
    const run = await failingRun(root, 'noop', true);
    expect(run.observed.deleteCalls.some(namesMcp)).toBe(true);
    expect(run.observed.pathScans).toBeGreaterThanOrEqual(2);
    expect(run.result.ok).toBe(false);
    expect(run.after).toBe(run.before);
    expect(protectedPresent(await allRows(root))).toContain('.mcp.json');
  });
});
