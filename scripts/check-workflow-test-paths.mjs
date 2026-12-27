#!/usr/bin/env node
// Fails when a GitHub workflow names a test file that does not exist.
// backlog.fix.ci-workflow-test-file-references-must-exist
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_REF = /(?<![\w*\/.-])(?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.(?:mjs|cjs|js|mts|ts|tsx)/g;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

export function extractTestFileRefs(text) {
  const refs = [];
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(TEST_REF)) refs.push({ ref: m[0], line: i + 1 });
  });
  return refs;
}

export function collectBasenames(root, dirs = ['tests', 'packages']) {
  const names = new Set();
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name)); }
      else names.add(e.name);
    }
  };
  for (const d of dirs) walk(join(root, d));
  return names;
}

export function findMissingTestRefs(root) {
  const wfDir = join(root, '.github', 'workflows');
  const basenames = collectBasenames(root);
  const missing = [];
  for (const f of readdirSync(wfDir).filter((n) => /\.ya?ml$/.test(n)).sort()) {
    const text = readFileSync(join(wfDir, f), 'utf8');
    for (const { ref, line } of extractTestFileRefs(text)) {
      const ok = ref.includes('/') ? existsSync(join(root, ref)) : basenames.has(basename(ref));
      if (!ok) missing.push({ workflow: `.github/workflows/${f}`, line, ref });
    }
  }
  return missing;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const missing = findMissingTestRefs(process.cwd());
  for (const m of missing) console.error(`${m.workflow}:${m.line}: test file not found: ${m.ref}`);
  if (missing.length > 0) process.exit(1);
  console.log('All test files named in workflows exist.');
}
