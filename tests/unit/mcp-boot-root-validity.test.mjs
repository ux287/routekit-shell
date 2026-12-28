// backlog.feat.mcp-boot-root-validity.non-project-root-fails-closed — AC1, AC2, AC3, AC5, AC7
//
// Pure lane-policy module, no server. Every case pins ROUTEKIT_PROJECT_ROOT / RKS_PROJECT_ROOT to
// temporary fixture paths (or unsets them) and restores them after each test.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadBootLanePolicy, laneReport, laneMode, decideLane } from "../../packages/mcp-rks/src/shared/lane-policy.mjs";

const ENV_KEYS = ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT", "RKS_VIA", "RKS_VIA_DEFAULT"];

const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-boot-root-validity-")));
const noLanesRoot = path.join(tmpBase, "no-lanes");
fs.mkdirSync(path.join(noLanesRoot, ".rks"), { recursive: true });
fs.writeFileSync(path.join(noLanesRoot, ".rks", "project.json"), JSON.stringify({ id: "fixture-no-lanes" }));
const noProjectJsonRoot = path.join(tmpBase, "no-project-json");
fs.mkdirSync(noProjectJsonRoot, { recursive: true });
const missingRoot = path.join(tmpBase, "does-not-exist");

const INVALID_MODE = laneMode({ status: "invalid", lanes: null }, "ide");

let saved;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});
afterAll(() => {
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function policyFor(root) {
  if (root === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
  else process.env.ROUTEKIT_PROJECT_ROOT = root;
  return loadBootLanePolicy();
}

function ideReport(root) {
  return laneReport(policyFor(root), "ide");
}

function refusal(root) {
  return decideLane({ lane: "ide", policy: policyFor(root), tool: "dendron_create_note", args: { filename: "x" } });
}

describe("non-project boot root status", () => {
  it("an existing directory without .rks/project.json reports a policy distinct from a no-lanes project and names the root", () => {
    const noLanes = ideReport(noLanesRoot);
    const nonProject = ideReport(noProjectJsonRoot);
    expect(noLanes.policy).toBe("absent");
    expect(nonProject.policy).not.toBe(noLanes.policy);
    expect(nonProject.root).toBe(noProjectJsonRoot);
  });

  it("a nonexistent ROUTEKIT_PROJECT_ROOT reports the same non-project status as an existing directory without .rks/project.json", () => {
    const missing = ideReport(missingRoot);
    const nonProject = ideReport(noProjectJsonRoot);
    expect(missing.policy).toBe(nonProject.policy);
    expect(missing.policy).not.toBe("absent");
    expect(missing.root).toBeNull();
  });

  it("an unset root reports the same non-project status", () => {
    const unset = ideReport(undefined);
    expect(unset.policy).toBe(ideReport(noProjectJsonRoot).policy);
    expect(unset.root).toBeNull();
  });
});

describe("no-lanes project keeps the opt-in behavior", () => {
  it("a project whose .rks/project.json has no lanes key reports policy absent, mode full and enforced false in the ide lane", () => {
    const report = ideReport(noLanesRoot);
    expect(report).toMatchObject({ policy: "absent", mode: "full", enforced: false, root: noLanesRoot });
    expect(report.error).toBeUndefined();
  });
});

describe("non-project root fails closed", () => {
  it("an existing directory without .rks/project.json reports the invalid-status mode, enforced true and an error naming the root", () => {
    const report = ideReport(noProjectJsonRoot);
    expect(report.mode).toBe(INVALID_MODE);
    expect(report.enforced).toBe(true);
    expect(report.error).toContain(noProjectJsonRoot);
  });

  it("a nonexistent root reports the invalid-status mode, enforced true and an error naming the configured path", () => {
    const report = ideReport(missingRoot);
    expect(report.mode).toBe(INVALID_MODE);
    expect(report.enforced).toBe(true);
    expect(report.error).toContain(missingRoot);
  });

  it("an unset root reports the invalid-status mode, enforced true and an error stating the root is unset", () => {
    const report = ideReport(undefined);
    expect(report.mode).toBe(INVALID_MODE);
    expect(report.enforced).toBe(true);
    expect(report.error).toMatch(/unset/i);
  });

  it("under a non-project root the ide lane admits dendron_read_note and refuses dendron_create_note", () => {
    const decide = (root, tool) => decideLane({ lane: "ide", policy: policyFor(root), tool, args: { filename: "x" } });
    expect(decide(noProjectJsonRoot, "dendron_read_note")).toBeNull();
    expect(decide(missingRoot, "dendron_read_note")).toBeNull();
    expect(decide(undefined, "dendron_read_note")).toBeNull();
    expect(decide(noProjectJsonRoot, "dendron_create_note")).toMatchObject({ ok: false });
    expect(decide(missingRoot, "dendron_create_note")).toMatchObject({ ok: false });
    expect(decide(undefined, "dendron_create_note")).toMatchObject({ ok: false });
  });
});

describe("non-project refusal names the root", () => {
  it("the refusal reason is no_project_root for every non-project root, distinct from lane_read_only and invalid_lane_policy", () => {
    const reasons = [refusal(noProjectJsonRoot).reason, refusal(missingRoot).reason, refusal(undefined).reason];
    expect(reasons).toEqual(["no_project_root", "no_project_root", "no_project_root"]);
    expect(reasons).not.toContain("lane_read_only");
    expect(reasons).not.toContain("invalid_lane_policy");
  });

  it("an existing directory without .rks/project.json: error and remedy name the root and .rks/project.json, not RKS_VIA_DEFAULT", () => {
    const r = refusal(noProjectJsonRoot);
    expect(r.error).toContain(noProjectJsonRoot);
    expect(r.remedy).toContain(r.error);
    expect(r.remedy).toContain("ROUTEKIT_PROJECT_ROOT");
    expect(r.remedy).toContain(".rks/project.json");
    expect(r.remedy).not.toContain("RKS_VIA_DEFAULT");
  });

  it("a nonexistent root: error and remedy name the configured path", () => {
    const r = refusal(missingRoot);
    expect(r.error).toContain(missingRoot);
    expect(r.remedy).toContain(r.error);
    expect(r.remedy).toContain(missingRoot);
    expect(r.remedy).toContain("ROUTEKIT_PROJECT_ROOT");
    expect(r.remedy).toContain(".rks/project.json");
    expect(r.remedy).not.toContain("RKS_VIA_DEFAULT");
  });

  it("an unset root: error and remedy state that the root is unset", () => {
    const r = refusal(undefined);
    expect(r.error).toMatch(/unset/i);
    expect(r.remedy).toContain(r.error);
    expect(r.remedy).toMatch(/unset/i);
    expect(r.remedy).toContain("ROUTEKIT_PROJECT_ROOT");
    expect(r.remedy).toContain(".rks/project.json");
    expect(r.remedy).not.toContain("RKS_VIA_DEFAULT");
  });
});

describe("empty or whitespace-only root counts as unset", () => {
  it("an empty or whitespace-only ROUTEKIT_PROJECT_ROOT is reported as unset, never as a nonexistent path", () => {
    const unset = ideReport(undefined);
    const records = [];
    for (const value of ["", "   "]) {
      const report = ideReport(value);
      const r = refusal(value);
      records.push({
        value,
        policy: report.policy,
        mode: report.mode,
        enforced: report.enforced,
        root: report.root,
        statesUnset: /unset/i.test(String(report.error)),
        saysDoesNotExist: String(report.error).includes("does not exist"),
        reason: r.reason,
        refusalErrorMatches: r.error === report.error,
      });
    }
    const expected = (value) => ({
      value,
      policy: unset.policy,
      mode: INVALID_MODE,
      enforced: true,
      root: null,
      statesUnset: true,
      saysDoesNotExist: false,
      reason: "no_project_root",
      refusalErrorMatches: true,
    });
    expect(records).toEqual([expected(""), expected("   ")]);
    expect(unset.policy).not.toBe("absent");
  });

  it("a whitespace-only ROUTEKIT_PROJECT_ROOT falls through to a nonexistent RKS_PROJECT_ROOT, which the error names", () => {
    process.env.RKS_PROJECT_ROOT = missingRoot;
    const report = ideReport("   ");
    expect(report.policy).toBe(ideReport(noProjectJsonRoot).policy);
    expect(report.policy).not.toBe("absent");
    expect(report.root).toBeNull();
    expect(report.error).toContain(missingRoot);
    expect(report.error).toContain("does not exist");
  });
});
