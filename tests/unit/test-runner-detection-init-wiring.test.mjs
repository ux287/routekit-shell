/**
 * backlog.feat.detect-project-test-runner — Stage 3 (MCP rks_init passes attach's testRunner through).
 *
 * attachProject and the registry are mocked (pattern: tests/unit/init-warnings.test.mjs); only
 * execSync is replaced, so runInitTool's own git runs for real inside a temp folder. Each test
 * carries a timeout.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, execSync: vi.fn() };
});
vi.mock("../../packages/cli/src/project/bootstrap.mjs", () => ({ attachProject: vi.fn() }));
vi.mock("../../packages/cli/src/project/index.js", () => ({ upsertProject: vi.fn(), getProjectById: vi.fn() }));

const { runInitTool } = await import("../../packages/mcp-rks/src/server/init.mjs");
const { attachProject } = await import("../../packages/cli/src/project/bootstrap.mjs");
const { getProjectById } = await import("../../packages/cli/src/project/index.js");

const TEST_TIMEOUT = 60_000;
const made = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function init(attachResult) {
  const name = `trd-init-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-trd-init-"));
  made.push(parentDir);
  attachProject.mockResolvedValue(attachResult);
  getProjectById.mockReturnValue({ id: name });
  return runInitTool({ projectName: name, parentDir });
}

describe("MCP rks_init passes attach's test runner result through", () => {
  it("returns attachProject's testRunner unchanged", async () => {
    const testRunner = { ok: true, result: null, stored: { written: true, path: ".rks/state/test-runner.json" }, lines: ["project root: mocha found"], error: null };
    const result = await init({ testRunner });
    expect(result.success).toBe(true);
    expect(result.testRunner).toEqual(testRunner);
    expect(result.warnings.filter((w) => /test runner/i.test(w))).toEqual([]);
  }, TEST_TIMEOUT);

  it("a testRunner with ok false becomes the warning 'test runner detection failed: <error>' and init still succeeds", async () => {
    const testRunner = { ok: false, result: null, stored: { written: false, reason: "detection_failed" }, lines: ["Test runner detection failed: boom"], error: "boom" };
    const result = await init({ testRunner });
    expect(result.success).toBe(true);
    expect(result.testRunner).toEqual(testRunner);
    expect(result.warnings).toContain("test runner detection failed: boom");
  }, TEST_TIMEOUT);

  it("an attach result with no testRunner adds no testRunner key and no test runner warning", async () => {
    const result = await init({});
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("testRunner");
    expect(result.warnings.filter((w) => /test runner/i.test(w))).toEqual([]);
  }, TEST_TIMEOUT);
});
