/**
 * backlog.feat.ops-flow-deterministic-branch-delete (unit tier, no subprocess).
 * Admission: ops init and executing admit rks_branch_delete with no transition, OPS_FLOW_TOOLS
 * has it, and open, story, qa and ship refuse it. Skill text: the ops skill names the tokened
 * call with the sentinel projectId and forbids rks_agent_git for deleting a branch.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkStateAllowed, getStates } from "../../packages/mcp-rks/src/shared/governor-state.mjs";
import { OPS_FLOW_TOOLS, STORY_FLOW_TOOLS, OPEN_FLOW_TOOLS } from "../../packages/mcp-rks/src/shared/governor-token.mjs";

const TOOL = "rks_branch_delete";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const md = fs.readFileSync(path.join(REPO_ROOT, ".claude/skills/ops/SKILL.md"), "utf8");
const lines = md.split("\n");

describe("ops flow admits rks_branch_delete", () => {
  it("ops init allows rks_branch_delete", () => {
    expect(checkStateAllowed("ops", "init", TOOL).allowed).toBe(true);
  });

  it("ops executing allows rks_branch_delete", () => {
    expect(checkStateAllowed("ops", "executing", TOOL).allowed).toBe(true);
  });

  it("no ops transitions map names rks_branch_delete", () => {
    const states = Object.entries(getStates("ops"));
    expect(states.length).toBeGreaterThan(0);
    const offenders = states
      .filter(([, def]) => Object.keys(def.transitions || {}).includes(TOOL))
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });

  it("OPS_FLOW_TOOLS has rks_branch_delete", () => {
    expect(OPS_FLOW_TOOLS.has(TOOL)).toBe(true);
  });

  it("open, story, qa and ship refuse rks_branch_delete in every state and their flow tool sets lack it", () => {
    const admitted = [];
    for (const flow of ["open", "story", "qa", "ship"]) {
      const states = Object.keys(getStates(flow));
      expect(states.length, flow).toBeGreaterThan(0);
      for (const state of states) {
        if (checkStateAllowed(flow, state, TOOL).allowed) admitted.push(`${flow}.${state}`);
      }
    }
    expect(admitted).toEqual([]);
    expect(STORY_FLOW_TOOLS.has(TOOL)).toBe(false);
    expect(OPEN_FLOW_TOOLS.has(TOOL)).toBe(false);
  });
});

describe("ops SKILL.md names rks_branch_delete as the branch-delete call", () => {
  it("every rks_branch_delete( line carries the sentinel projectId and the governor token", () => {
    const hit = lines.filter((l) => l.includes("rks_branch_delete("));
    expect(hit.length).toBeGreaterThan(0);
    for (const l of hit) {
      expect(l).toContain("projectId: '__RKS_SOURCE_PROJECT__'");
      expect(l).toContain("_governorToken: TOKEN");
    }
  });

  it("the skill forbids rks_agent_git for deleting a branch", () => {
    expect(md).toMatch(/never use `?rks_agent_git`? to delete a branch/i);
  });
});
