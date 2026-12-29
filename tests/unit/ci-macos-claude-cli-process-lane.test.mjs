import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CI = parseYaml(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
const JOBS = CI.jobs || {};
const MAC_ENTRIES = Object.entries(JOBS).filter(([, job]) => String(job?.['runs-on'] || '').startsWith('macos'));
const MAC = MAC_ENTRIES.length ? MAC_ENTRIES[0][1] : {};
const STEPS = Array.isArray(MAC.steps) ? MAC.steps : [];
const RUNS = STEPS.map((s) => (typeof s.run === 'string' ? s.run.trim() : '')).filter(Boolean);
const LINUX_JOBS = ['sha-guard', 'provenance', 'unit-tests', 'integration-tests', 'e2e-tests'];

describe('ci.yml — macOS claude-cli process lane', () => {
  it('has exactly one job whose runs-on is macos-latest', () => {
    expect(MAC_ENTRIES).toHaveLength(1);
    expect(MAC['runs-on']).toBe('macos-latest');
  });

  it('runs only the unit-tier vitest command filtered to claude-cli and plan-worker', () => {
    const testRuns = RUNS.filter((r) => /vitest|npm\s+(run\s+)?test/.test(r));
    expect(testRuns).toHaveLength(1);
    const tokens = testRuns[0].split(/\s+/);
    expect(tokens.slice(0, 5)).toEqual(['npx', 'vitest', 'run', '--config', 'vitest.config.unit.mjs']);
    expect(tokens.slice(5).sort()).toEqual(['--bail=0', 'claude-cli', 'plan-worker']);
  });

  it('is gated on sha-guard like unit-tests and is not continue-on-error', () => {
    expect([].concat(MAC.needs || [])).toContain('sha-guard');
    expect(String(MAC.if || '')).toContain("needs.sha-guard.outputs.skip != 'true'");
    expect(MAC['continue-on-error']).toBeUndefined();
    for (const step of STEPS) {
      expect(step['continue-on-error'], step.name || step.run || step.uses).toBeUndefined();
    }
  });

  it('sets ROUTEKIT_RAG_EMBEDDINGS_MODE stub, uses Node 22 and runs npm ci', () => {
    const testStep = STEPS.find((s) => typeof s.run === 'string' && /vitest/.test(s.run)) || {};
    const env = { ...(CI.env || {}), ...(MAC.env || {}), ...(testStep.env || {}) };
    expect(env.ROUTEKIT_RAG_EMBEDDINGS_MODE).toBe('stub');
    const setupNode = STEPS.find((s) => String(s.uses || '').startsWith('actions/setup-node'));
    expect(setupNode).toBeDefined();
    expect(String(setupNode.with?.['node-version'])).toBe('22');
    expect(RUNS).toContain('npm ci');
  });

  it('leaves the existing Linux jobs present on ubuntu-latest with unit-tests gating intact', () => {
    for (const name of LINUX_JOBS) {
      expect(JOBS[name]?.['runs-on'], name).toBe('ubuntu-latest');
    }
    expect(JOBS['unit-tests'].needs).toBe('sha-guard');
    expect(JOBS['unit-tests'].if).toBe("needs.sha-guard.outputs.skip != 'true'");
  });
});
