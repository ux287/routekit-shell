import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REFINEMENT_TYPES, runRefineApplyTool } from "../../packages/mcp-rks/src/server/refine.mjs";
import * as refineMod from "../../packages/mcp-rks/src/server/refine.mjs";
import { getStates, transitionOnResult, validateChainMachine, CHAIN_MACHINE } from "../../packages/mcp-rks/src/shared/governor-state.mjs";
import { chainStateTools } from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import * as tokenMod from "../../packages/mcp-rks/src/shared/governor-token.mjs";
import { semanticCoverageCheck } from "../../packages/mcp-rks/src/server/plan-quality.mjs";
import { makeTempDir, writeFile, ensureDir } from "../helpers/tmp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const REMOVED_STATES = ["decompose-gated", "decomposing", "child_active"];
const REMOVED_KEYS = ["refine_apply.decomposed", "refine.decompose_suggested", "child.complete", "child.failed"];
const CHILD_HELPERS = ["setChildQueue", "getActiveChild", "updateChildState", "advanceToNextChild", "getChildSummary"];
const walkMjs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walkMjs(path.join(dir, e.name)) : e.name.endsWith(".mjs") ? [path.join(dir, e.name)] : []);
const SRC_FILES = () => walkMjs(path.join(ROOT, "packages/mcp-rks/src"));

describe("build-time decompose retired — (c1) handler and type", () => {
  it("REFINEMENT_TYPES does not include decompose", () => {
    expect(REFINEMENT_TYPES).not.toContain("decompose");
  });
  it("the rks_refine_apply schema enum in the MCP surface golden omits decompose", () => {
    const golden = read("tests/integration/fixtures/mcp-surface.golden.json");
    expect(golden).toContain('"acknowledge_multi_file"');
    expect(golden).not.toContain('"decompose"');
  });
  it("the rks_refine and rks_refine_apply tool descriptions no longer advertise decomposition", () => {
    expect(read("packages/mcp-rks/src/server.mjs")).not.toMatch(/decompos/i);
    expect(read("tests/integration/fixtures/mcp-surface.golden.json")).not.toMatch(/decompos/i);
  });
  it("runRefineApplyTool handles a decompose refinement exactly as an unlisted type and writes nothing", async () => {
    const PROBLEM = "backlog.feat.six-acs";
    const acs = [1, 2, 3, 4, 5, 6].map((n) => `- [ ] AC${n} criterion number ${n}`).join("\n");
    const story = `---\nid: "${PROBLEM}"\nphase: "draft"\ntargetFiles:\n  - path: "src/a.mjs"\n    op: "edit"\n---\n\n## Problem\n\nSix criteria.\n\n## Acceptance Criteria\n\n${acs}\n`;
    const run = async (type) => {
      const root = makeTempDir("decompose_retired");
      ensureDir(path.join(root, "notes"));
      ensureDir(path.join(root, "src"));
      writeFile(path.join(root, "src/a.mjs"), "export const a = 1;\n");
      writeFile(path.join(root, "notes", `${PROBLEM}.md`), story);
      const res = await runRefineApplyTool({ projectRoot: root, problemId: PROBLEM, projectId: "p", refinements: [{ type }] });
      return {
        res,
        notes: fs.readdirSync(path.join(root, "notes")),
        after: fs.readFileSync(path.join(root, "notes", `${PROBLEM}.md`), "utf8"),
      };
    };
    const d = await run("decompose");
    const u = await run("no_such_type");
    expect(d.res.ok).toBe(u.res.ok);
    expect(d.res.status).toBe(u.res.status);
    expect(d.res.applied).toHaveLength(1);
    expect(d.res.applied[0].inapplicable).toBe(true);
    expect(d.res.applied[0].cause).toBe("unrecognized_type");
    expect(d.res.applied[0].cause).toBe(u.res.applied[0].cause);
    expect(d.res.decomposed).not.toBe(true);
    expect(d.notes).toEqual([`${PROBLEM}.md`]);
    expect(d.after).toMatch(/^phase:\s*"?draft"?\s*$/m);
    expect(d.after).not.toMatch(/^decomposed:/m);
    expect(d.after).not.toContain("childStories");
  });
  it("no source under packages/mcp-rks/src assigns phase decomposed or decomposed true, and the handler-only helpers are gone", () => {
    for (const name of ["autoCommitChildNotes", "isValidKebabSlug", "deriveSlugFromACs"]) expect(refineMod[name]).toBeUndefined();
    const offenders = SRC_FILES().filter((f) => {
      const s = fs.readFileSync(f, "utf8");
      return /\.phase\s*=(?!=)\s*["']decomposed["']/.test(s) || /\.decomposed\s*=(?!=)\s*true\b/.test(s);
    }).map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
  });
});

describe("build-time decompose retired — (a) states and child queue", () => {
  it("the story chain machine has no decompose-gated, decomposing or child_active state and no decompose result keys", () => {
    const states = getStates("story");
    for (const s of REMOVED_STATES) expect(states[s]).toBeUndefined();
    for (const def of Object.values(states)) {
      for (const k of REMOVED_KEYS) expect(def.resultTransitions?.[k]).toBeUndefined();
    }
    expect(transitionOnResult("story", "refining", "refine_apply.decomposed")).not.toBe("decomposing");
  });
  it("the admission table admits no tool in the removed states and the shipped machine still validates", () => {
    for (const s of REMOVED_STATES) expect([...(chainStateTools("story", s) ?? [])]).toEqual([]);
    expect(() => validateChainMachine(CHAIN_MACHINE)).not.toThrow();
  });
  it("governor-token exports no child-queue helpers and sessions carry no child queue", () => {
    for (const name of CHILD_HELPERS) expect(tokenMod[name]).toBeUndefined();
    for (const rel of ["packages/mcp-rks/src/server.mjs", "packages/mcp-rks/src/server/handlers/ship.mjs"]) {
      const src = read(rel);
      for (const name of CHILD_HELPERS) expect(src, `${rel} ${name}`).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    try {
      const { session } = tokenMod.createSession({ projectId: "p", flowType: "story", problemId: "backlog.feat.no-child-queue" });
      expect(session).not.toHaveProperty("childQueue");
      expect(session).not.toHaveProperty("activeChildIndex");
    } finally {
      tokenMod.resetToken();
    }
    const writers = SRC_FILES().filter((f) => /childQueue|activeChildIndex/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(ROOT, f));
    expect(writers).toEqual([]);
  });
});

describe("build-time decompose retired — (b) plan-review advice", () => {
  it("semanticCoverageCheck offers add_detail or acceptable and falls back to add_detail", async () => {
    let prompt = "";
    // semanticCoverageCheck reads result?.score from an OBJECT, and only the score <= 2 branch carries a suggestion.
    const llmCall = async (p) => { prompt = typeof p === "string" ? p : JSON.stringify(p); return { score: 2, reasoning: "r", missingCriteria: [] }; };
    const result = await semanticCoverageCheck("## Acceptance Criteria\n- [ ] a", { steps: [] }, llmCall);
    expect(prompt).toContain('"add_detail"');
    expect(prompt).toContain('"acceptable"');
    expect(prompt).not.toMatch(/"decompose"/);
    expect(result.severity).toBe("error");
    expect(result.suggestion).toBe("add_detail");
  });
});

describe("build-time decompose retired — prompts and Dispatcher docs", () => {
  it("governor-build.md carries no decompose instruction, gated state, call shape or decomposed return", () => {
    const src = read(".rks/prompts/governor-build.md");
    for (const s of ['type: "decompose"', 'type "decompose"', "decompose-gated", "## Decompose-Gated State", "## Decompose Call Shape", "STOP per decompose rule", "decomposed: true"]) expect(src).not.toContain(s);
    expect(src).toContain("## Decomposed Child — Test Coverage Rule");
  });
  it("the child-project template governor-build.md carries no decomposed return", () => {
    const src = read("templates/base/.rks/prompts/governor-build.md");
    expect(src).not.toContain("decomposed: true");
    expect(src).not.toContain("orphanedTests");
  });
  it("governor-po.md carries no rks_refine_apply decompose instruction and still states the Independent Value test", () => {
    const src = read(".rks/prompts/governor-po.md");
    expect(src).not.toContain('type: "decompose"');
    expect(src.split("\n").some((l) => l.includes("rks_refine_apply") && l.includes("independentValue"))).toBe(false);
    expect(src).toContain("Independent Value Rule");
  });
  it("the Dispatcher docs carry no handling for a Build review (decomposed) return", () => {
    for (const rel of ["CLAUDE.md", "templates/generic/CLAUDE.md", "templates/base/CLAUDE.md", ".claude/skills/build/SKILL.md"]) {
      const src = read(rel);
      expect(src, rel).not.toContain("(decomposed");
      expect(src, rel).not.toContain("decomposed: true");
    }
  });
});
