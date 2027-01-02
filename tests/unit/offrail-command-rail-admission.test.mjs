/**
 * backlog.feat.offrail-command-rail: admission sets, the read-only and remote lanes, the advertised schema
 * (read from the golden that mcp-surface-characterization pins to the live server), the zod schema and the
 * handler source, the all-tiers partition wrapper, and the absence of the option name from the new
 * module. Unit tier: child_process is mocked (spawnSync is a vi.fn), so nothing is spawned; server.mjs and
 * governance.mjs are read as text only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "child_process";
import {
  COMMON_TOOL_NAMES,
  STATE_BYPASS_TOOL_NAMES,
  UNPROTECTED_TOOL_NAMES,
  READ_ONLY_EXEMPT_TOOL_NAMES,
} from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { READ_ONLY_TOOLS, REMOTE_LANE_TOOLS, decideLane, readLanePolicy } from "../../packages/mcp-rks/src/shared/lane-policy.mjs";
import * as runner from "../../packages/mcp-rks/src/exec/command-runner.mjs";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn() };
});

const TOOL = "rks_offrail_run";
const NL = "\n";
const readRel = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const temps = [];

beforeEach(() => {
  spawnSync.mockReset();
  spawnSync.mockReturnValue({ status: 0, signal: null, stdout: "ok", stderr: "" });
});
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("rks_offrail_run admission", () => {
  it("is in COMMON and STATE_BYPASS and not in UNPROTECTED or READ_ONLY_EXEMPT", () => {
    expect(COMMON_TOOL_NAMES).toContain(TOOL);
    expect(STATE_BYPASS_TOOL_NAMES).toContain(TOOL);
    expect(UNPROTECTED_TOOL_NAMES).not.toContain(TOOL);
    expect(READ_ONLY_EXEMPT_TOOL_NAMES).not.toContain(TOOL);
  });

  it("stays out of READ_ONLY_TOOLS and a read-only lane refuses it", () => {
    expect(READ_ONLY_TOOLS.has(TOOL)).toBe(false);
    const policy = readLanePolicy({ lanes: { dispatch: "read-only" } });
    expect(decideLane({ lane: "dispatch", policy, tool: TOOL, args: {} })).toMatchObject({ ok: false, reason: "lane_read_only" });
    // Control: a READ_ONLY_TOOLS member on the same lane is admitted.
    expect(decideLane({ lane: "dispatch", policy, tool: "rks_git_state", args: {} })).toBeNull();
  });

  it("the remote lane refuses it", () => {
    expect(REMOTE_LANE_TOOLS.has(TOOL)).toBe(false);
    expect(decideLane({ lane: "remote", policy: readLanePolicy({}), tool: TOOL, args: {}, tokenValid: true, bootProjectId: "p" })).not.toBeNull();
  });

  it("is advertised with projectId, commandId, optional outputPath and _governorToken and returns the result inline without raw", () => {
    const golden = JSON.parse(readRel("../integration/fixtures/mcp-surface.golden.json"));
    const entries = golden.tools.filter((t) => t.name === TOOL);
    expect(entries).toHaveLength(1);
    expect(Object.keys(entries[0].inputSchema.properties).sort()).toEqual(["_governorToken", "commandId", "outputPath", "projectId"]);
    expect([...entries[0].inputSchema.required].sort()).toEqual(["commandId", "projectId"]);
    const server = readRel("../../packages/mcp-rks/src/server.mjs");
    const start = server.indexOf("const offRailRunSchema = z.object({");
    expect(start).toBeGreaterThan(-1);
    const body = server.slice(start, server.indexOf(NL + "});", start));
    const keys = body.split(NL).slice(1).map((l) => l.match(/^ {2}([A-Za-z_][A-Za-z0-9_]*):/)?.[1]).filter(Boolean);
    expect(keys).toEqual(["projectId", "commandId", "outputPath"]);
    expect(body.includes("outputPath: z.string().optional(),")).toBe(true);
    expect(server).toContain("  rks_offrail_run: offRailRunSchema,");
    expect(server).not.toContain("export const offRailRunSchema");
    const gov = readRel("../../packages/mcp-rks/src/server/handlers/governance.mjs");
    const at = gov.indexOf("registerHandler(\"rks_offrail_run\"");
    expect(at).toBeGreaterThan(-1);
    const handler = gov.slice(at, gov.indexOf(NL + "  });", at));
    expect([
      handler.includes("offRailRunSchema.parse(cleanArgs)"),
      handler.includes("guardrailsRunCommand(projectRoot, {"),
      handler.includes("JSON.stringify(res, null, 2)"),
      /\braw\b/.test(handler),
    ]).toEqual([true, true, true, false]);
  });

  it("exports partitionByConfigAllTiers matching runProjectTests all-tier routing and keeps partitionByConfig unexported", () => {
    expect(typeof runner.partitionByConfigAllTiers).toBe("function");
    expect(Object.hasOwn(runner, "partitionByConfig")).toBe(false);
    const root = mkdtempSync(join(tmpdir(), "offrail-command-rail-unit-"));
    temps.push(root);
    for (const name of ["vitest.config.mock.mjs", "vitest.config.e2e.mjs", "vitest.config.workflow.mjs"]) writeFileSync(join(root, name), "export default {};\n");
    const U = "tests/unit/u.test.mjs";
    const I = "tests/integration/i.test.mjs";
    const W = "tests/integration/w.workflow.test.mjs";
    const E = "tests/e2e/e.test.mjs";
    const R = "tests/r.test.mjs";
    const paths = [U, I, W, E, R];
    const configOf = (args) => args[args.indexOf("--config") + 1];
    const routed = () => Object.fromEntries(spawnSync.mock.calls.map(([, args]) => [configOf(args), args.filter((a) => a.startsWith("tests/"))]));
    const parts = runner.partitionByConfigAllTiers(root, paths);
    expect(parts.every((p) => typeof p.tier === "string" && typeof p.config === "string" && Array.isArray(p.paths))).toBe(true);
    runner.runProjectTests(root, { testPaths: paths, routeAllTiers: true });
    expect(Object.fromEntries(parts.filter((p) => p.paths.length > 0).map((p) => [p.config, p.paths]))).toEqual(routed());
    expect(routed()).toEqual({ "vitest.config.unit.mjs": [U, R], "vitest.config.mock.mjs": [I], "vitest.config.workflow.mjs": [W], "vitest.config.e2e.mjs": [E] });
    // Without the all-tiers option runProjectTests keeps routing e2e and workflow paths to the unit and
    // mock configs, as before (pinned in detail by command-runner-integration-config-routing.test.mjs).
    spawnSync.mockClear();
    runner.runProjectTests(root, { testPaths: paths });
    const plain = routed();
    expect(Object.keys(plain).sort()).toEqual(["vitest.config.mock.mjs", "vitest.config.unit.mjs"]);
    expect(Object.values(plain).flat().sort()).toEqual([...paths].sort());
  });

  it("the new module never names the all-tiers option", () => {
    const src = readRel("../../packages/mcp-rks/src/shared/offrail-command-scope.mjs");
    expect(src.includes("route" + "AllTiers")).toBe(false);
    expect(src.includes("partitionByConfigAllTiers")).toBe(true);
  });
});
