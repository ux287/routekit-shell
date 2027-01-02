// backlog.fix.read-provenance-exempt-prefix-chained-read
// Spawns the canonical enforce-read-provenance hook with Bash commands that start with
// npm, node, pnpm, npx or ls against a fresh temp project and asserts exit status and
// provenance-blocks.log entries.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOffRailSession, committedDeployedHook } from '../helpers/off-rail-deployed-hooks.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK_REL = path.join('hooks', 'read', 'enforce-read-provenance.mjs');
const CANONICAL = path.join(REPO_ROOT, 'packages', HOOK_REL);
const DEPLOYED = path.join(REPO_ROOT, '.routekit', HOOK_REL);
const TEMPLATE = path.join(REPO_ROOT, 'templates', 'generic', '.routekit', HOOK_REL);

const BLOCK_POLICY =
  'provenance_enforcement:\n  enabled: true\n  mode: block\n  strict_rag_paths:\n    - /notes/\n  runtime_paths:\n    - package.json\n';

const REMOVED_LINE =
  "if (/^\\s*(npm|node|pnpm|npx)\\s+/.test(command) || /^\\s*ls\\s+/.test(command)) return ops;";

const CHAINED_READS = [
  'ls && cat notes/x.md',
  'ls -la; cat notes/x.md',
  'npm test && cat notes/x.md',
  'node x.mjs; head notes/x.md',
  'npx cat notes/x.md',
];

const OP_FREE = [
  'npm test',
  'npx vitest run --config vitest.config.unit.mjs tests/unit/read-provenance-git-classifier.test.mjs',
  'node scripts/analyze-vitest-report.mjs',
  'ls -la notes/',
  'npm test 2>&1 | tail -20',
];

let root;

function runHook(command) {
  const r = spawnSync(process.execPath, [CANONICAL], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, session_id: `rpe-${randomUUID()}` }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: '' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  return { status: r.status, stderr: r.stderr || '' };
}

function blockEntries() {
  const log = path.join(root, '.routekit', 'telemetry', 'provenance-blocks.log');
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function resetLog() {
  fs.rmSync(path.join(root, '.routekit', 'telemetry', 'provenance-blocks.log'), { force: true });
}

// Returns a problem string, or null when the command exited 2 and appended exactly one entry with
// the expected tool and path and allowed false. Callers collect problems and assert once.
function singleBlockProblem(cmd, tool, expectedPath) {
  resetLog();
  const r = runHook(cmd);
  const entries = blockEntries();
  if (r.status !== 2) return `${cmd}: exit ${r.status}, expected 2`;
  if (entries.length !== 1) return `${cmd}: ${entries.length} log entries, expected 1`;
  const [e] = entries;
  if (e.tool !== tool) return `${cmd}: tool ${e.tool}, expected ${tool}`;
  if (e.path !== expectedPath) return `${cmd}: path ${JSON.stringify(e.path)}, expected ${expectedPath}`;
  if (e.allowed !== false) return `${cmd}: allowed ${e.allowed}, expected false`;
  return null;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-rpe-'));
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# fixture\n', 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), '{}\n', 'utf8');
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes', 'x.md'), 'a\n', 'utf8');
  fs.mkdirSync(path.join(root, '.routekit'), { recursive: true });
  fs.writeFileSync(path.join(root, '.routekit', 'read-policy.yaml'), BLOCK_POLICY, 'utf8');
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('read-provenance exempt-prefix scan', () => {
  it('blocks a read chained after or run through an exempt prefix (AC1)', () => {
    const problems = CHAINED_READS.map((cmd) => singleBlockProblem(cmd, 'Bash(read)', 'notes/x.md')).filter(Boolean);
    expect(CHAINED_READS.length).toBe(5);
    expect(problems).toEqual([]);
  });

  it('logs a Bash read for a cat inside a command substitution (AC1)', () => {
    resetLog();
    runHook('ls $(cat notes/x.md)');
    const reads = blockEntries().filter((e) => e.tool === 'Bash(read)');
    expect(reads.length).toBeGreaterThan(0);
  });

  it('blocks a sed edit chained after an exempt prefix (AC2)', () => {
    expect(singleBlockProblem('pnpm test; sed -i s/a/b/ notes/x.md', 'Bash(edit)', 'notes/x.md')).toBeNull();
  });

  it('blocks a redirect write from an exempt-prefix command (AC2)', () => {
    expect(singleBlockProblem('npm test > notes/x.md', 'Bash(write)', 'notes/x.md')).toBeNull();
  });

  it('leaves common exempt-prefix commands op-free (AC3)', () => {
    resetLog();
    const problems = [];
    for (const cmd of OP_FREE) {
      const r = runHook(cmd);
      if (r.status !== 0) problems.push(`${cmd}: exit ${r.status}, expected 0`);
    }
    expect(OP_FREE.length).toBe(5);
    expect(problems).toEqual([]);
    expect(blockEntries()).toHaveLength(0);
  });

  it('removes the whole-command prefix early return (AC4)', () => {
    const src = fs.readFileSync(CANONICAL, 'utf8');
    expect(src).toContain('function detectBashFileOps(');
    expect(src).not.toContain(REMOVED_LINE);
  });

  it('keeps the template copy byte-identical to the canonical hook (AC5)', () => {
    const canonical = fs.readFileSync(CANONICAL);
    expect(canonical.length).toBeGreaterThan(0);
    expect(fs.readFileSync(TEMPLATE).equals(canonical)).toBe(true);
  });

  // While an off-rail session (isOffRailSession; CI is not consulted) has relocated the read tier
  // (hooks.bak/read present), the live copy is absent and the relocated copy must be exactly HEAD's
  // committed deployed copy; in every other state, CI included, the deployed copy must be
  // byte-identical to the canonical hook. @see backlog.fix.offrail-deployed-hook-witnesses-session-state
  it('keeps the deployed copy byte-identical to the canonical hook outside an off-rail session (AC5)', () => {
    const bakRead = path.join(REPO_ROOT, '.routekit', 'hooks.bak', 'read');
    const offRail = fs.existsSync(bakRead) && isOffRailSession(REPO_ROOT);
    if (offRail) {
      expect(fs.existsSync(DEPLOYED)).toBe(false);
      expect(fs.readFileSync(path.join(bakRead, 'enforce-read-provenance.mjs')).equals(committedDeployedHook(REPO_ROOT, 'read/enforce-read-provenance.mjs'))).toBe(true);
    } else {
      expect(fs.readFileSync(DEPLOYED).equals(fs.readFileSync(CANONICAL))).toBe(true);
    }
  });
});
