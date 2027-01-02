// CREATE FILE: tests/unit/phase-repair-requires-governor-token.test.mjs
/**
 * backlog.fix.phase-repair-requires-governor-token: decide-level and source-level witnesses.
 * rks_phase_repair leaves UNPROTECTED_TOOL_NAMES, and two session-required rows refuse it with no
 * valid token whether or not the token gate is bypassed. Pure: no git, no subprocess, no network.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADMISSION_TABLE,
  COMMON_TOOL_NAMES,
  STATE_BYPASS_TOOL_NAMES,
  UNPROTECTED_TOOL_NAMES,
  decide,
  evaluateRows,
  validateAdmissionTable,
} from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { CHAIN_MACHINE } from "../../packages/mcp-rks/src/shared/governor-state.mjs";
import { UNPROTECTED_TOOLS, isProtectedTool } from "../../packages/mcp-rks/src/shared/governor-token.mjs";
import { resolvePhaseAdvanceSuppression } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TABLE_SRC = fs.readFileSync(path.join(ROOT, "packages/mcp-rks/src/shared/admission-table.mjs"), "utf8");
const TOOL = "rks_phase_repair";
const SUPPLIED_INVALID_ROW = "session.token.session-required.supplied-invalid";
const TOKENLESS_ROW = "session.route.session-required.tokenless";
const NEW_ROW_IDS = [SUPPLIED_INVALID_ROW, TOKENLESS_ROW];
const OPEN_SESSION = { flowType: "open", state: "init", problemId: null };

const sessionInput = ({ tool = TOOL, args = { projectId: "p" }, session = null, tokenPresent, tokenValid = false, tokenGateArmed = true, leaseRefused = false }) => ({
  tool, args, session, context: { stage: "session", tokenPresent, tokenValid, tokenGateArmed, leaseRefused },
});

describe("rks_phase_repair requires a live governor session token (admission table)", () => {
  it("rks_phase_repair is protected: absent from UNPROTECTED_TOOL_NAMES and UNPROTECTED_TOOLS, still COMMON and STATE_BYPASS", () => {
    expect(UNPROTECTED_TOOL_NAMES).not.toContain(TOOL);
    expect(UNPROTECTED_TOOLS.has(TOOL)).toBe(false);
    expect(isProtectedTool(TOOL)).toBe(true);
    expect(COMMON_TOOL_NAMES).toContain(TOOL);
    expect(STATE_BYPASS_TOOL_NAMES).toContain(TOOL);
    // Positive control: a tool that stays unprotected is still listed in both.
    expect(UNPROTECTED_TOOL_NAMES).toContain("rks_governor_end");
    expect(UNPROTECTED_TOOLS.has("rks_governor_end")).toBe(true);
  });

  it("two session-required rows list only rks_phase_repair, carry no tokenGateArmed column, and the table validates", () => {
    const rows = NEW_ROW_IDS.map((id) => ADMISSION_TABLE.find((r) => r.id === id));
    expect(rows[0]).toMatchObject({ stage: "session", layer: "token", effect: "deny", tokenValid: false, tokenPresent: true, reason: "unauthorized" });
    expect(rows[1]).toMatchObject({ stage: "session", layer: "route", effect: "route", tokenValid: false, tokenPresent: false, reason: "unauthorized" });
    expect(rows.map((r) => [...r.tools])).toEqual([[TOOL], [TOOL]]);
    expect(rows.map((r) => Object.hasOwn(r, "tokenGateArmed"))).toEqual([false, false]);
    expect(rows[0].remedy).toContain("rks_governor_init");
    expect(rows[1].remedy).toContain("rks_governor_init");
    expect(() => validateAdmissionTable(ADMISSION_TABLE, CHAIN_MACHINE)).not.toThrow();
  });

  it("gate bypassed: tokenless routes and a dead token is denied; no tokenless input is ever allowed", () => {
    const tokenless = decide(sessionInput({ tokenPresent: false, tokenGateArmed: false }));
    const dead = decide(sessionInput({ tokenPresent: true, tokenGateArmed: false }));
    expect(tokenless).toMatchObject({ effect: "route", layer: "route", reason: "unauthorized", matchedRule: TOKENLESS_ROW });
    expect(dead).toMatchObject({ effect: "deny", layer: "token", reason: "unauthorized", matchedRule: SUPPLIED_INVALID_ROW });
    // Tool parameters do not open a tokenless path.
    const fullArgs = { projectId: "p", storyId: "backlog.x", dispositions: [], enforcementApproval: { files: [], commit: "0".repeat(40) } };
    expect(decide(sessionInput({ args: fullArgs, tokenPresent: false, tokenGateArmed: false }))).toMatchObject({ effect: "route", matchedRule: TOKENLESS_ROW });
    expect(decide(sessionInput({ args: fullArgs, tokenPresent: true, tokenGateArmed: false }))).toMatchObject({ effect: "deny", matchedRule: SUPPLIED_INVALID_ROW });
    // Every no-valid-token combination: collected in the loop, asserted once after it.
    const effects = [];
    for (const tokenPresent of [true, false]) {
      for (const tokenGateArmed of [true, false]) {
        for (const leaseRefused of [true, false]) effects.push(decide(sessionInput({ tokenPresent, tokenGateArmed, leaseRefused })).effect);
      }
    }
    expect(effects).toHaveLength(8);
    expect(effects).not.toContain("allow");
    // Positive control: the bypass is unchanged for another protected tool.
    expect(decide(sessionInput({ tool: "rks_plan", tokenPresent: false, tokenGateArmed: false }))).toMatchObject({ effect: "allow", matchedRule: "session.token.gate-bypassed" });
  });

  it("gate armed: tokenless routes and a dead token is denied, as for any other protected tool", () => {
    const tokenless = decide(sessionInput({ tokenPresent: false }));
    const dead = decide(sessionInput({ tokenPresent: true }));
    expect(tokenless).toMatchObject({ effect: "route", layer: "route", reason: "unauthorized" });
    expect(dead).toMatchObject({ effect: "deny", layer: "token", reason: "unauthorized" });
    const planTokenless = decide(sessionInput({ tool: "rks_plan", tokenPresent: false }));
    const planDead = decide(sessionInput({ tool: "rks_plan", tokenPresent: true }));
    expect([tokenless.effect, tokenless.layer]).toEqual([planTokenless.effect, planTokenless.layer]);
    expect([dead.effect, dead.layer]).toEqual([planDead.effect, planDead.layer]);
  });

  it("a valid token is admitted in every flow and chain state, and a refused lease is denied by the lease row", () => {
    const outcomes = [];
    for (const flowType of Object.keys(CHAIN_MACHINE)) {
      for (const state of Object.keys(CHAIN_MACHINE[flowType].states)) {
        const d = decide(sessionInput({ session: { flowType, state, problemId: null }, tokenPresent: true, tokenValid: true }));
        outcomes.push(`${flowType}/${state}:${d.effect}`);
      }
    }
    expect(outcomes).toContain("open/init:allow");
    expect(outcomes.filter((o) => !o.endsWith(":allow"))).toEqual([]);
    const lost = decide(sessionInput({ session: OPEN_SESSION, tokenPresent: true, tokenValid: true, leaseRefused: true }));
    expect(lost).toMatchObject({ effect: "deny", layer: "lease", reason: "lease_lost", matchedRule: "session.lease.lost" });
    // Contrast: an unprotected tool never reaches the lease row.
    const unprotected = decide(sessionInput({ tool: "rks_governor_end", session: OPEN_SESSION, tokenPresent: true, tokenValid: true, leaseRefused: true }));
    expect(unprotected.layer).not.toBe("lease");
  });

  it("every tool other than rks_phase_repair decides exactly as the table without the two new rows", () => {
    const baseline = ADMISSION_TABLE.filter((r) => !NEW_ROW_IDS.includes(r.id));
    expect(baseline).toHaveLength(ADMISSION_TABLE.length - 2);
    const tools = [...new Set([
      ...ADMISSION_TABLE.flatMap((r) => r.tools ?? []),
      ...UNPROTECTED_TOOL_NAMES,
      ...COMMON_TOOL_NAMES,
      "rks_plan", "rks_exec", "rks_release", "no_such_tool_x",
    ])].sort();
    const sessions = [null, OPEN_SESSION, { flowType: "story", state: "init", problemId: "backlog.x" }];
    const inputs = [];
    for (const tool of tools) {
      for (const [tokenPresent, tokenValid] of [[false, false], [true, false], [true, true]]) {
        for (const tokenGateArmed of [true, false]) {
          for (const leaseRefused of [true, false]) {
            for (const session of tokenValid ? sessions : [null]) inputs.push(sessionInput({ tool, session, tokenPresent, tokenValid, tokenGateArmed, leaseRefused }));
          }
        }
      }
    }
    const changed = inputs.filter((i) => JSON.stringify(decide(i)) !== JSON.stringify(evaluateRows(baseline, i))).map((i) => i.tool);
    expect(inputs.length).toBeGreaterThan(tools.length);
    // rks_phase_repair is the only tool whose decision moved (and it did move: the positive control).
    expect([...new Set(changed)]).toEqual([TOOL]);
  });

  it("no admission-table.mjs comment says rks_phase_repair is unprotected or token-free", () => {
    // Scope: every run of consecutive comment lines that names rks_phase_repair or sits directly above a
    // 'rks_phase_repair' list entry. The run is joined into one string, so a phrase wrapped across two
    // lines still matches. Comments about other tools are out of scope: rks_memory_save is token-free by
    // design and its comment says so.
    const isComment = (l) => l.startsWith("//") || l.startsWith("*") || l.startsWith("/*");
    const phaseRepairCommentBlocks = (src) => {
      const blocks = [];
      let run = [];
      for (const line of src.split("\n").map((l) => l.trim())) {
        if (isComment(line)) {
          run.push(line);
          continue;
        }
        if (run.length > 0 && (run.some((l) => l.includes("rks_phase_repair")) || line === "'rks_phase_repair',")) {
          blocks.push(run.map((l) => l.replace(/^(\/\*\*?|\*\/|\*|\/\/)\s?/, "")).join(" "));
        }
        run = [];
      }
      return blocks;
    };
    const forbidden = [
      /rks_phase_repair is unprotected/i,
      /token-free/i,
      /no live session at all/i,
      /COMMON and UNPROTECTED/,
      /requiring a token would mean/i,
      /mutates only a phase field/i,
    ];
    const offendingIn = (src) => phaseRepairCommentBlocks(src).filter((b) => forbidden.some((re) => re.test(b)));

    // Negative control: the pre-change comments (verbatim lines) are all caught, including a phrase that
    // wraps across two lines, while the unrelated rks_memory_save comment is not in scope.
    const preChange = [
      "  // flow-scoped because the condition it repairs is produced by a ship that has already ENDED",
      "  // its session — the repair legitimately runs with no live session at all, so binding it to a",
      "  // flow would make it unreachable in exactly the state it exists for.",
      "  'rks_phase_repair',",
      "  // rks_phase_repair is unprotected for the same reason it is COMMON: the suppressed ship that",
      "  // creates its condition has already ended the session, so requiring a token would mean opening",
      "  'rks_phase_repair',",
      "  // state check for the same reason it is COMMON and UNPROTECTED. It mutates only a phase",
      "  // field, on evidence of a commit it verifies itself, and the state it repairs is one where",
      "  'rks_phase_repair',",
      "  // Token-free memory save, called directly by the /memory skill. Safe ONLY because it can write",
      "  'rks_memory_save',",
    ].join("\n");
    expect(phaseRepairCommentBlocks(preChange)).toHaveLength(3);
    expect(offendingIn(preChange)).toHaveLength(3);
    expect(offendingIn("  // ... It mutates only a phase\n  // field, on evidence\n  'rks_phase_repair',")).toHaveLength(1);

    // The real file: the two remaining list entries (COMMON and STATE_BYPASS) each carry a comment, the
    // UNPROTECTED note and the session-required rows name the tool, and none of them says it is token-free.
    const entries = TABLE_SRC.split("\n").filter((l) => l.trim() === "'rks_phase_repair',");
    const blocks = phaseRepairCommentBlocks(TABLE_SRC);
    expect(entries).toHaveLength(2);
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(offendingIn(TABLE_SRC)).toEqual([]);
    // The source read is the real file: it names this story beside the new rows.
    expect(TABLE_SRC).toContain("backlog.fix.phase-repair-requires-governor-token");
  });

  it("REPAIR_REMEDY and TRUNCATED_REMEDY say to open a governor session and pass its token", () => {
    const repair = resolvePhaseAdvanceSuppression({ step: "review", acCoverage: { assessed: true, notCovered: ["criterion a"], uncertain: [], covered: [] } });
    const truncated = resolvePhaseAdvanceSuppression({
      step: "review",
      acCoverage: { assessed: true, notCovered: [], uncertain: [], covered: [] },
      diffTruncation: { truncated: true, unseenFiles: ["a.mjs"], originalChars: 10, includedChars: 5 },
    });
    expect(repair.reason).toMatch(/^ac_not_covered/);
    expect(truncated.reason).toMatch(/^ac_coverage_truncated_diff \(/);
    expect(repair.remedy).toMatch(/open a governor session/);
    expect(repair.remedy).toContain("rks_governor_init");
    expect(repair.remedy).toContain("_governorToken");
    expect(repair.remedy).toContain("rks_phase_repair");
    expect(truncated.remedy).toMatch(/open a governor session/);
    expect(truncated.remedy).toContain("rks_governor_init");
    expect(truncated.remedy).toContain("_governorToken");
    expect(truncated.remedy).toContain("rks_phase_repair");
  });

  it("TOOL_TO_AGENT_MAP has no rks_phase_repair key", async () => {
    const { TOOL_TO_AGENT_MAP } = await import("../../packages/mcp-rks/src/server.mjs");
    expect(Object.keys(TOOL_TO_AGENT_MAP).length).toBeGreaterThan(0);
    expect(Object.hasOwn(TOOL_TO_AGENT_MAP, TOOL)).toBe(false);
  });
});
