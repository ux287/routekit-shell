/**
 * backlog.fix.plan-worker-timestamps-before-first-log
 * installIsoTimestamps lives in a dependency-free module (src/shared/iso-timestamps.mjs) that
 * bin/plan-worker.mjs imports first and calls as its first statement, so every worker-log line is
 * stamped. planner-llm.mjs re-exports it. The real-process test spawns the worker with
 * process.execPath and no shell, so it runs on macOS, Linux and Windows.
 */
import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installIsoTimestamps } from '../../packages/mcp-rks/src/shared/iso-timestamps.mjs';
import { installIsoTimestamps as reExported } from '../../packages/mcp-rks/src/server/planner-llm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SHARED_REL = 'packages/mcp-rks/src/shared/iso-timestamps.mjs';
const WORKER_REL = 'packages/mcp-rks/bin/plan-worker.mjs';
const PLANNER_LLM_REL = 'packages/mcp-rks/src/server/planner-llm.mjs';
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/;
const FIXED = () => Date.UTC(2026, 11, 7, 15, 15, 52);

describe('iso-timestamps module', () => {
  it('has no import statement, dynamic import or require', () => {
    const src = read(SHARED_REL);
    expect(src).toContain('export function installIsoTimestamps('); // positive control: the real module was read
    expect(src).not.toMatch(/^\s*import\b/m);
    expect(src).not.toMatch(/\bimport\s*\(/);
    expect(src).not.toMatch(/\brequire\s*\(/);
  });

  it('stamps a string first argument, inserts the stamp before any other first argument and leaves later arguments unchanged', () => {
    const error = vi.fn();
    const warn = vi.fn();
    const target = { error, warn };
    installIsoTimestamps(target, FIXED);
    const extra = { pid: 1 };
    const err = new Error('boom');
    target.error('[plan-worker] FATAL: x', extra);
    target.error(err, 'tail');
    expect(error.mock.calls[0]).toEqual(['2026-12-07T15:15:52.000Z [plan-worker] FATAL: x', extra]);
    expect(error.mock.calls[0][1]).toBe(extra);
    expect(error.mock.calls[1]).toEqual(['2026-12-07T15:15:52.000Z', err, 'tail']);
    expect(error.mock.calls[1][1]).toBe(err);
  });

  it('wraps console.error and console.warn only and returns the target', () => {
    const error = vi.fn();
    const warn = vi.fn();
    const log = vi.fn();
    const target = { error, warn, log };
    expect(installIsoTimestamps(target, FIXED)).toBe(target);
    target.warn('[project] config fallback');
    expect(warn.mock.calls[0]).toEqual(['2026-12-07T15:15:52.000Z [project] config fallback']);
    expect(target.log).toBe(log);
    expect(target.error).not.toBe(error);
    expect(target.warn).not.toBe(warn);
  });
});

describe('planner-llm.mjs re-export', () => {
  it('planner-llm.mjs re-exports the shared installIsoTimestamps and no longer defines it', () => {
    expect(typeof installIsoTimestamps).toBe('function');
    expect(reExported).toBe(installIsoTimestamps);
    const src = read(PLANNER_LLM_REL);
    expect(src).toMatch(/export\s*\{\s*installIsoTimestamps\s*\}\s*from\s*['"]\.\.\/shared\/iso-timestamps\.mjs['"]/);
    expect(src).not.toMatch(/function\s+installIsoTimestamps\s*\(/);
  });
});

describe('plan-worker.mjs order (source)', () => {
  it('the iso-timestamps import is the first import line and installIsoTimestamps(console) precedes the console.log redirect, dotenv.config and every [plan-worker] literal', () => {
    const src = read(WORKER_REL);
    const firstImport = src.match(/^import\s[^\n]*$/m);
    expect(firstImport).not.toBeNull();
    expect(firstImport[0]).toMatch(/from\s*['"]\.\.\/src\/shared\/iso-timestamps\.mjs['"]/);
    const installAt = src.search(/^installIsoTimestamps\(console\);/m);
    const redirectAt = src.indexOf('console.log = ');
    const dotenvAt = src.indexOf('dotenv.config(');
    const firstLogAt = src.indexOf('[plan-worker]');
    expect({ installAt, redirectAt, dotenvAt, firstLogAt }).toEqual({
      installAt: expect.any(Number), redirectAt: expect.any(Number), dotenvAt: expect.any(Number), firstLogAt: expect.any(Number),
    });
    expect([installAt, redirectAt, dotenvAt, firstLogAt].every((i) => i > -1)).toBe(true);
    expect(installAt).toBeLessThan(redirectAt);
    expect(installAt).toBeLessThan(dotenvAt);
    expect(installAt).toBeLessThan(firstLogAt);
  });
});

describe('plan-worker stderr (real process)', () => {
  it('every non-empty stderr line of a worker started with a missing params file begins with an ISO-8601 timestamp', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rks-pw-iso-')));
    try {
      const missing = path.join(tmp, 'no-such-params.json');
      const env = {
        PATH: process.env.PATH ?? '',
        NODE_NO_WARNINGS: '1',
        ROUTEKIT_PROJECT_ROOT: tmp,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      };
      const r = spawnSync(process.execPath, [path.join(ROOT, WORKER_REL), missing], {
        cwd: tmp, env, encoding: 'utf8', timeout: 15_000,
      });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(1);
      const lines = String(r.stderr).split(/\r?\n/).filter((l) => l.trim() !== '');
      expect(lines.some((l) => l.includes('[plan-worker] FATAL'))).toBe(true);
      expect(lines.filter((l) => !ISO_PREFIX.test(l))).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
