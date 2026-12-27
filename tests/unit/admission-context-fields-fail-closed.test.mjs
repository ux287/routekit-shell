// CREATE FILE: tests/unit/admission-context-fields-fail-closed.test.mjs
// backlog.fix.admission-context-fields-fail-closed: an admission context field the caller leaves out
// reads as the value that admits less; an explicit value keeps its meaning; every call that passes
// all the fields its stage reads gets the same decision as before.
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolation: HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() before the module under
// test loads. No process.env spread follows these assignments.
const SAVED = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "admission-fail-closed-home-"));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.XDG_CONFIG_HOME = path.join(TMP_HOME, ".config");

const { decide, laneRefuses, remoteTokenRejected } = await import("../../packages/mcp-rks/src/shared/admission-table.mjs");

afterAll(() => {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

const ENV = { RKS_ACTOR: "a" };
const ABSENT = { status: "absent", lanes: null };
const REFINING = { flowType: "story", state: "refining", problemId: null };
const pick = (d) => ({ effect: d.effect, matchedRule: d.matchedRule });

describe("admission context fields fail closed", () => {
  it("AC1 omitted tokenGateArmed reads as an armed gate", () => {
    const d = decide({ tool: "rks_release", session: null, context: { stage: "session", tokenPresent: false, tokenValid: false } });
    expect(d.effect).not.toBe("allow");
    expect(d.matchedRule).not.toBe("session.token.gate-bypassed");
    expect(d).toMatchObject({ effect: "route", matchedRule: "session.route.tokenless" });
  });

  it("AC2 explicit tokenGateArmed false keeps session.token.gate-bypassed", () => {
    const d = decide({ tool: "rks_release", session: null, context: { stage: "session", tokenPresent: false, tokenValid: false, tokenGateArmed: false } });
    expect(d).toMatchObject({ effect: "allow", matchedRule: "session.token.gate-bypassed" });
  });

  it("AC3 omitted leaseRefused refuses lease_lost", () => {
    const omitted = decide({ tool: "rks_plan", session: REFINING, context: { stage: "session", tokenPresent: true, tokenValid: true, tokenGateArmed: true } });
    expect(omitted).toMatchObject({ effect: "deny", reason: "lease_lost", layer: "lease", matchedRule: "session.lease.lost" });
    const held = decide({ tool: "rks_plan", session: REFINING, context: { stage: "session", tokenPresent: true, tokenValid: true, tokenGateArmed: true, leaseRefused: false } });
    expect(held).toMatchObject({ effect: "allow", layer: "chain" });
  });

  it("AC4 omitted tokenPresent at the bootstrap stage passes through", () => {
    const omitted = decide({ tool: "rks_agent_research", args: { projectId: "p" }, context: { stage: "bootstrap", tokenGateArmed: true } });
    expect(omitted.matchedRule).toBe("bootstrap.passthrough");
    expect(omitted).not.toHaveProperty("action");
    // Positive control: an explicit tokenPresent false is still the self-bootstrap row.
    const tokenless = decide({ tool: "rks_agent_research", args: { projectId: "p" }, context: { stage: "bootstrap", tokenPresent: false, tokenGateArmed: true } });
    expect(tokenless).toMatchObject({ matchedRule: "bootstrap.open.research-self-bootstrap", action: "bootstrap_session" });
  });

  it("AC5 omitted tokenPresent does not reach the tokenless read-only row", () => {
    const omitted = decide({ tool: "rks_git_state", session: null, context: { stage: "session", tokenValid: false, tokenGateArmed: true } });
    expect(omitted.matchedRule).not.toBe("session.token.tokenless-read-only");
    expect(omitted).toMatchObject({ effect: "deny", matchedRule: "session.token.supplied-invalid" });
    // Positive control: an explicit tokenPresent false still matches the tokenless read-only row.
    const tokenless = decide({ tool: "rks_git_state", session: null, context: { stage: "session", tokenPresent: false, tokenValid: false, tokenGateArmed: true } });
    expect(tokenless).toMatchObject({ effect: "allow", matchedRule: "session.token.tokenless-read-only" });
  });

  it("AC6 omitted tokenPresent fires the remote token refusal", () => {
    expect(remoteTokenRejected({ context: { lane: "remote", tokenValid: false } })).toBe(true);
    expect(remoteTokenRejected({ context: { lane: "remote", tokenPresent: false, tokenValid: false } })).toBe(false);
    const d = decide({
      tool: "rks_governor_init",
      args: { projectId: "p" },
      context: { stage: "lane", lane: "remote", policy: ABSENT, tokenValid: false, bootProjectId: "p", env: ENV },
    });
    expect(d).toMatchObject({ effect: "deny", matchedRule: "lane.remote-token-required" });
  });

  it("AC7 omitted lane policy reads as read-only", () => {
    expect(laneRefuses({ tool: "rks_exec", args: {}, context: { lane: "ide", env: ENV } })).toBe(true);
    expect(laneRefuses({ tool: "rks_exec", args: {}, context: { lane: "ide", policy: null, env: ENV } })).toBe(true);
    // read-only, not refuse-all: a read-only-mode tool is still admitted.
    expect(laneRefuses({ tool: "rks_rag_query", args: {}, context: { lane: "ide", env: ENV } })).toBe(false);
    // An absent-status policy (project with no lanes block) stays full.
    expect(laneRefuses({ tool: "rks_exec", args: {}, context: { lane: "ide", policy: ABSENT, env: ENV } })).toBe(false);
    expect(decide({ tool: "rks_exec", args: {}, context: { stage: "lane", lane: "ide", tokenPresent: false, env: ENV } }))
      .toMatchObject({ effect: "deny", matchedRule: "lane.policy-refusal" });
  });

  it("AC8 omitted lane reads as the remote lane", () => {
    const call = (context) => laneRefuses({ tool: "rks_project_get", args: { projectId: "p" }, context: { policy: ABSENT, tokenValid: true, env: ENV, ...context } });
    expect(call({})).toBe(true);
    expect(call({ lane: "" })).toBe(true);
    // Positive control: the same call in a non-remote lane with an absent-status policy is admitted.
    expect(call({ lane: "ide" })).toBe(false);
  });

  it("AC9 explicit call shapes keep their decisions", () => {
    const session = (tool, s, tokenPresent, tokenValid, tokenGateArmed, leaseRefused) =>
      ({ tool, args: { projectId: "p" }, session: s, context: { stage: "session", tokenPresent, tokenValid, tokenGateArmed, leaseRefused } });
    const cases = [
      // server.mjs lane stage (_laneInput carries lane, policy, tokenPresent; remote adds tokenValid, bootProjectId).
      [{ tool: "rks_exec", args: {}, context: { stage: "lane", lane: "ide", policy: ABSENT, tokenPresent: false, env: ENV } }, { effect: "allow", matchedRule: "lane.admit" }],
      [{ tool: "rks_exec", args: {}, context: { stage: "lane", lane: "mcp", policy: { status: "ok", lanes: { mcp: "read-only" } }, tokenPresent: true, env: ENV } }, { effect: "deny", matchedRule: "lane.policy-refusal" }],
      [{ tool: "rks_governor_init", args: { projectId: "p" }, context: { stage: "lane", lane: "remote", policy: ABSENT, tokenPresent: true, tokenValid: false, bootProjectId: "p", env: ENV } }, { effect: "deny", matchedRule: "lane.remote-token-required" }],
      // server.mjs bootstrap stage (tokenPresent, tokenGateArmed).
      [{ tool: "rks_agent_research", args: { projectId: "p" }, context: { stage: "bootstrap", tokenPresent: false, tokenGateArmed: true } }, { effect: "allow", matchedRule: "bootstrap.open.research-self-bootstrap" }],
      [{ tool: "rks_agent_research", args: { projectId: "p" }, context: { stage: "bootstrap", tokenPresent: true, tokenGateArmed: true } }, { effect: "allow", matchedRule: "bootstrap.passthrough" }],
      // server.mjs and governor-token.mjs session stage (all four facts).
      [session("rks_plan", REFINING, true, true, true, false), { effect: "allow", matchedRule: "session.chain.story.refining" }],
      [session("rks_plan", REFINING, true, true, true, true), { effect: "deny", matchedRule: "session.lease.lost" }],
      [session("rks_release", null, false, false, true, false), { effect: "route", matchedRule: "session.route.tokenless" }],
      [session("rks_git_state", null, false, false, true, false), { effect: "allow", matchedRule: "session.token.tokenless-read-only" }],
      [session("rks_release", null, true, false, true, false), { effect: "deny", matchedRule: "session.token.supplied-invalid" }],
      [session("rks_release", null, false, false, false, false), { effect: "allow", matchedRule: "session.token.gate-bypassed" }],
    ];
    const actual = cases.map(([input]) => pick(decide(input)));
    expect(actual).toEqual(cases.map(([, want]) => want));
  });
});
