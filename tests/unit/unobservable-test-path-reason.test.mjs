// backlog.fix.unobservable-test-file-refused-before-build: AC1-AC5 for unobservableTestPathReason.
// Temp directories only; no real repo state is read.
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unobservableTestPathReason } from "../../packages/mcp-rks/src/exec/command-runner.mjs";

const MOCK = "vitest.config.mock.mjs";
const WORKFLOW = "vitest.config.workflow.mjs";
const E2E = "vitest.config.e2e.mjs";
const dirs = [];

function makeRoot(configs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unobservable-path-"));
  dirs.push(dir);
  for (const name of configs) fs.writeFileSync(path.join(dir, name), "export default {};\n");
  return dir;
}

afterAll(() => {
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

describe("unobservableTestPathReason", () => {
  it("AC1 returns outside_every_tier for a packages node:test spec when the mock config exists", () => {
    const root = makeRoot([MOCK]);
    expect(unobservableTestPathReason(root, "packages/mcp-rks/__tests__/mcp-contract.spec.mjs")).toBe("outside_every_tier");
  });

  it("AC2 returns null for unit, top-level and integration test paths when the mock config exists", () => {
    const root = makeRoot([MOCK]);
    const got = ["tests/unit/a.test.mjs", "tests/a.spec.mjs", "tests/integration/a.test.mjs"].map((p) => unobservableTestPathReason(root, p));
    expect(got).toEqual([null, null, null]);
  });

  it("AC3 routes workflow and e2e paths by whether their config exists", () => {
    const bare = makeRoot([MOCK]);
    const full = makeRoot([MOCK, WORKFLOW, E2E]);
    expect({
      workflowWith: unobservableTestPathReason(full, "tests/integration/a.workflow.test.mjs"),
      workflowWithout: unobservableTestPathReason(bare, "tests/integration/a.workflow.test.mjs"),
      e2eWith: unobservableTestPathReason(full, "tests/e2e/a.test.mjs"),
      e2eWithout: unobservableTestPathReason(bare, "tests/e2e/a.test.mjs"),
    }).toEqual({
      workflowWith: null,
      workflowWithout: "workflow_config_absent",
      e2eWith: null,
      e2eWithout: "e2e_config_absent",
    });
  });

  it("AC4 returns not_a_test_file for a helper and invalid_path for absolute, dot-dot, empty and non-string paths with or without the mock config", () => {
    const withMock = makeRoot([MOCK]);
    const noMock = makeRoot([]);
    const badPaths = (root) => [path.join(root, "tests", "unit", "a.test.mjs"), "tests/../x/a.test.mjs", "", "   ", "./", 42, null];
    const helper = unobservableTestPathReason(withMock, "tests/unit/helper.mjs");
    const invalidWithMock = badPaths(withMock).map((p) => unobservableTestPathReason(withMock, p));
    const invalidNoMock = badPaths(noMock).map((p) => unobservableTestPathReason(noMock, p));
    const seven = ["invalid_path", "invalid_path", "invalid_path", "invalid_path", "invalid_path", "invalid_path", "invalid_path"];
    expect({ helper, invalidWithMock, invalidNoMock }).toEqual({
      helper: "not_a_test_file",
      invalidWithMock: seven,
      invalidNoMock: seven,
    });
  });

  it("AC5 makes no judgement on a valid path without the mock config, returns check_failed for a bad projectRoot and never throws", () => {
    const root = makeRoot([]);
    const paths = ["packages/x/__tests__/a.spec.mjs", "tests/unit/helper.mjs", "tests/e2e/a.test.mjs", "tests/integration/a.workflow.test.mjs"];
    const noMock = paths.map((p) => unobservableTestPathReason(root, p));
    const badRoots = ["", null, undefined, 7, {}].map((r) => unobservableTestPathReason(r, "tests/unit/a.test.mjs"));
    expect({ noMock, badRoots }).toEqual({
      noMock: [null, null, null, null],
      badRoots: ["check_failed", "check_failed", "check_failed", "check_failed", "check_failed"],
    });
  });
});
