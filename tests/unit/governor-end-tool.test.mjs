/**
 * backlog.feat.governor-session-end — rks_governor_end handler outcomes and wiring (unit tier).
 *
 * The handler is exercised directly against the real governor-token module with a temp project
 * root (sessions persist under <root>/.rks/session/governor). No subprocess is spawned.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleGovernorInit } from "../../packages/mcp-rks/src/tools/governor-init.mjs";
import { TOOL_NAME, INPUT_SCHEMA, handleGovernorEnd } from "../../packages/mcp-rks/src/tools/governor-end.mjs";
import { getSession, setProjectRoot, resetToken, setToken, COMMON_TOOLS, UNPROTECTED_TOOLS, setPendingStash, clearPendingStash, setGuardrailsDisabled, endSession, flushPendingStashPops } from "../../packages/mcp-rks/src/shared/governor-token.mjs";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerGitHandlers } from "../../packages/mcp-rks/src/server/handlers/git.mjs";

// backlog.fix.stash-handler-pending-stash-gated-on-result: the rks_stash handler-path tests drive the
// real registered handler; only git (runGitStash) and project resolution (loadContext) are stubbed.
// Spread mocks, so every other export, and every pre-existing test here, sees the real modules.
const gh = vi.hoisted(() => ({ runGitStash: null, root: null }));
vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runGitStash: (...args) => gh.runGitStash(...args),
}));
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: async (projectId) => ({ record: { id: projectId, root: gh.root }, projectJson: {} }),
}));
import { TOOL_AGENTS, agentsForToolCall } from "../../packages/mcp-rks/src/llm/claude-cli/subscription-status.mjs";
import { CHILD_RKS_ALLOW_TOOLS, CHILD_RKS_PROMPT_TOOLS } from "../../packages/cli/src/project/child-permissions.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const PROJECT = "governor-end-fixture";
let root;

async function openSession() {
  const r = await handleGovernorInit({ projectId: PROJECT, flowType: "open" });
  expect(r.ok).toBe(true);
  return r.token;
}
const recordPath = (token) => path.join(root, ".rks", "session", "governor", `${token}.json`);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-governor-end-"));
  setProjectRoot(root);
  try { resetToken(); setToken(null); } catch { /* fresh module */ }
});

describe("rks_governor_end handler", () => {
  it("module shape: name and schema", () => {
    expect(TOOL_NAME).toBe("rks_governor_end");
    expect(INPUT_SCHEMA.required).toEqual(["projectId"]);
    expect(Object.keys(INPUT_SCHEMA.properties).sort()).toEqual(["_governorToken", "projectId"]);
  });

  it("no token -> token_required, no session touched", async () => {
    const token = await openSession();
    expect(await handleGovernorEnd({ projectId: PROJECT }, undefined)).toMatchObject({ ok: false, reason: "token_required" });
    expect(getSession(token)).not.toBeNull();
  });

  it("live session -> ended true with pre-end flowType/state; observed gone; second call session_not_live", async () => {
    const token = await openSession();
    const before = { ...getSession(token) };
    expect(fs.existsSync(recordPath(token))).toBe(true);
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: true, ended: true, flowType: before.flowType, state: before.state });
    expect(before.flowType).toBe("open");
    expect(getSession(token)).toBeNull();
    expect(fs.existsSync(recordPath(token))).toBe(false);
    expect(await handleGovernorEnd({ projectId: PROJECT }, token)).toMatchObject({ ok: true, ended: false, reason: "session_not_live" });
  });

  it("unknown token -> session_not_live", async () => {
    expect(await handleGovernorEnd({ projectId: PROJECT }, "no-such-token")).toMatchObject({ ok: true, ended: false, reason: "session_not_live" });
  });

  it("a session persisted on disk but absent from memory (MCP restart) is rehydrated and ended", async () => {
    const token = await openSession();
    const persisted = fs.readFileSync(recordPath(token), "utf8");
    // Simulate a server restart: memory is cleared (resetToken also removes records), then the
    // on-disk record is put back exactly as it was, with the same project root.
    resetToken();
    fs.mkdirSync(path.dirname(recordPath(token)), { recursive: true });
    fs.writeFileSync(recordPath(token), persisted);
    expect(getSession(token)).toBeNull();
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: true, ended: true, flowType: "open" });
    expect(r.reason).toBeUndefined();
    expect(getSession(token)).toBeNull();
    expect(fs.existsSync(recordPath(token))).toBe(false);
  });

  it("project mismatch -> project_mismatch, session stays live", async () => {
    const token = await openSession();
    expect(await handleGovernorEnd({ projectId: "other-project" }, token)).toMatchObject({ ok: false, reason: "project_mismatch" });
    expect(getSession(token)).not.toBeNull();
  });

  for (const flags of [["guardrailsDisabled"], ["pendingStash"], ["guardrailsDisabled", "pendingStash"]]) {
    it(`end_blocked lists exactly ${flags.join("+")}; session stays live, nothing restored or popped`, async () => {
      const token = await openSession();
      const s = getSession(token);
      for (const f of flags) s[f] = f === "pendingStash" ? { ref: "stash@{0}" } : true;
      const r = await handleGovernorEnd({ projectId: PROJECT }, token);
      expect(r).toMatchObject({ ok: false, reason: "end_blocked", flowType: "open", state: s.state });
      expect(r.blockedBy).toEqual(flags);
      // endSession never ran: the session and its flags are untouched and the record persists.
      const after = getSession(token);
      expect(after).not.toBeNull();
      for (const f of flags) expect(after[f]).toBeTruthy();
      expect(fs.existsSync(recordPath(token))).toBe(true);
    });
  }

  // backlog.fix.governor-end-blocked-holds-project-lease
  const STASH_UNBLOCK = { blockedBy: "pendingStash", tool: "rks_stash", action: "pop", then: "rks_governor_end" };

  it("pendingStash end_blocked never invokes the registered stash cleanup", async () => {
    const token = await openSession();
    let cleanupCalls = 0;
    setPendingStash(token, async () => { cleanupCalls += 1; });
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: false, reason: "end_blocked" });
    expect(r.blockedBy).toContain("pendingStash");
    await new Promise((resolve) => setImmediate(resolve));
    expect(cleanupCalls).toBe(0);
    expect(getSession(token).pendingStash).toBe(true);
    clearPendingStash(token);
  });

  it("pendingStash end_blocked names the rks_stash pop unblock", async () => {
    const token = await openSession();
    setPendingStash(token, async () => {});
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r.reason).toBe("end_blocked");
    expect(r.unblock).toEqual([STASH_UNBLOCK]);
    expect(r.message).toContain("rks_stash");
    expect(r.message).toContain("rks_governor_end");
    clearPendingStash(token);
  });

  it("after the rks_stash pop unblock a second end ends the session and releases the lease", async () => {
    const token = await openSession();
    setPendingStash(token, async () => {});
    expect((await handleGovernorEnd({ projectId: PROJECT }, token)).reason).toBe("end_blocked");
    // rks_stash pop clears pendingStash (server/handlers/git.mjs); that is the governed unblock.
    clearPendingStash(token);
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: true, ended: true });
    expect(r.lease?.released).toBe(true);
    expect(getSession(token)).toBeNull();
    expect(fs.existsSync(recordPath(token))).toBe(false);
  });

  it("guardrailsDisabled-only end_blocked is unchanged and carries no stash unblock", async () => {
    const token = await openSession();
    setGuardrailsDisabled(token, true);
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: false, reason: "end_blocked" });
    expect(r.blockedBy).toEqual(["guardrailsDisabled"]);
    expect(r).not.toHaveProperty("unblock");
    expect(getSession(token)).not.toBeNull();
    expect(fs.existsSync(recordPath(token))).toBe(true);
    setGuardrailsDisabled(token, false);
  });

  // ── rks_stash handler path (backlog.fix.stash-handler-pending-stash-gated-on-result) ──
  const passSchema = { parse: (x) => x };
  const stashCall = () => {
    const r = createHandlerRegistry();
    registerGitHandlers(r, new Proxy({}, { get: () => passSchema }));
    const handler = r.lookupHandler("rks_stash");
    return (token, args) => handler({ projectId: PROJECT, ...args }, Object.freeze({ tool: "rks_stash", args, governorToken: token }));
  };
  // Each mocked result is returned in order; every call is recorded with its action.
  const scriptStash = (...results) => {
    const calls = [];
    gh.root = root;
    gh.runGitStash = async (args) => { calls.push(args.action); return results.length ? results.shift() : { ok: true, action: args.action }; };
    return calls;
  };
  // backlog.fix.stash-created-detected-by-ref-movement: the handler arms on stashCreated, not message text.
  const SAVED_SHA = "0123456789abcdef0123456789abcdef01234567";
  const SAVED = { ok: true, action: "save", message: "Saved working directory and index state On staging: wip", stashCreated: true, stashSha: SAVED_SHA };
  const CONFLICT = { ok: false, error: "CONFLICT (content): Merge conflict in a.txt" };

  it("rks_stash handler: a successful pop clears pendingStash and a following end ends the session and releases the lease", async () => {
    const token = await openSession();
    const stash = stashCall();
    scriptStash(SAVED, { ok: true, action: "pop" });
    await stash(token, { action: "save", message: "wip" });
    expect(getSession(token).pendingStash).toBe(true);
    await stash(token, { action: "pop" });
    expect(getSession(token).pendingStash).toBeFalsy();
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r).toMatchObject({ ok: true, ended: true });
    expect(r.lease?.released).toBe(true);
  });

  it("rks_stash handler: a failed or conflicting pop keeps pendingStash, the end stays blocked and the auto-pop cleanup stays registered", async () => {
    const token = await openSession();
    const stash = stashCall();
    const calls = scriptStash(SAVED, CONFLICT);
    await stash(token, { action: "save", message: "wip" });
    await stash(token, { action: "pop" });
    expect(getSession(token).pendingStash).toBe(true);
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r.reason).toBe("end_blocked");
    expect(r.blockedBy).toContain("pendingStash");
    calls.length = 0;
    endSession(token);
    await flushPendingStashPops();
    expect(calls).toEqual(["pop"]);
  });

  it("rks_stash handler: a successful drop clears pendingStash", async () => {
    const token = await openSession();
    const stash = stashCall();
    scriptStash(SAVED, { ok: true, action: "drop" });
    await stash(token, { action: "save", message: "wip" });
    await stash(token, { action: "drop" });
    expect(getSession(token).pendingStash).toBeFalsy();
  });

  it("rks_stash handler: a failed drop keeps pendingStash", async () => {
    const token = await openSession();
    const stash = stashCall();
    scriptStash(SAVED, CONFLICT);
    await stash(token, { action: "save", message: "wip" });
    await stash(token, { action: "drop" });
    expect(getSession(token).pendingStash).toBe(true);
    clearPendingStash(token);
  });

  it("rks_stash handler: a failed save arms no pendingStash and registers no cleanup", async () => {
    const token = await openSession();
    const stash = stashCall();
    const calls = scriptStash({ ok: false, error: "fatal: not a git repository" });
    await stash(token, { action: "save", message: "wip" });
    expect(getSession(token).pendingStash).toBeFalsy();
    calls.length = 0;
    endSession(token);
    await flushPendingStashPops();
    expect(calls).toEqual([]);
  });

  it("rks_stash handler: a save that created no stash entry arms no pendingStash and registers no cleanup", async () => {
    const token = await openSession();
    const stash = stashCall();
    const calls = scriptStash({ ok: true, action: "save", message: "", stashCreated: false, stashSha: null });
    await stash(token, { action: "save", message: "wip" });
    expect(getSession(token).pendingStash).toBeFalsy();
    calls.length = 0;
    endSession(token);
    await flushPendingStashPops();
    expect(calls).toEqual([]);
  });

  it("rks_stash handler: a conflicting auto-pop at session end yields a flushPendingStashPops outcome of ok false with the pop error", async () => {
    const token = await openSession();
    const stash = stashCall();
    scriptStash(SAVED, CONFLICT);
    await stash(token, { action: "save", message: "wip" });
    expect(getSession(token).pendingStash).toBe(true);
    endSession(token);
    const outcomes = await flushPendingStashPops();
    const mine = outcomes.find((o) => o?.token === token);
    expect(mine).toBeDefined();
    expect(mine.ok).toBe(false);
    expect(mine.error).toContain("CONFLICT (content): Merge conflict in a.txt");
  });

  it("pendingStash end_blocked names drop as the discard alternative and says a failed or conflicting pop leaves pendingStash set", async () => {
    const token = await openSession();
    setPendingStash(token, async () => {});
    const r = await handleGovernorEnd({ projectId: PROJECT }, token);
    expect(r.reason).toBe("end_blocked");
    expect(r.message).toContain('action "drop"');
    expect(r.message).toMatch(/failed or conflicting pop leaves pendingStash set/);
    clearPendingStash(token);
  });

  it("admission sets: COMMON_TOOLS and UNPROTECTED_TOOLS; init stays first common tool", () => {
    expect(COMMON_TOOLS.has("rks_governor_end")).toBe(true);
    expect(UNPROTECTED_TOOLS.has("rks_governor_end")).toBe(true);
    expect(Array.from(COMMON_TOOLS)[0]).toBe("rks_governor_init");
  });
});

describe("rks_governor_end wiring", () => {
  const PROMPTS = ["po", "qa", "arch", "research", "build", "ship"].map((n) => `.rks/prompts/governor-${n}.md`);
  for (const p of PROMPTS) {
    it(`${p}: first bullet under ## Rules names rks_governor_end; no Session end heading`, () => {
      const src = read(p);
      const start = src.indexOf("\n## Rules\n");
      expect(start).toBeGreaterThan(-1);
      const rest = src.slice(start + "\n## Rules\n".length);
      const firstBullet = rest.split("\n").find((l) => l.startsWith("- "));
      expect(firstBullet).toContain("rks_governor_end");
      expect(src).not.toMatch(/^## .*session end/im);
    });
  }

  it("Tool Allowlists of qa and arch list rks_governor_end; Call ONLY rules name it", () => {
    for (const p of [".rks/prompts/governor-qa.md", ".rks/prompts/governor-arch.md"]) {
      const src = read(p);
      expect(src.slice(src.indexOf("## Tool Allowlist"))).toContain("  - rks_governor_end");
    }
    for (const p of [".rks/prompts/governor-build.md", ".rks/prompts/governor-qa.md"]) {
      const line = read(p).split("\n").find((l) => l.startsWith("- Call ONLY"));
      expect(line).toContain("rks_governor_end");
    }
  });

  it("TOOL_AGENTS classifies rks_governor_end as running no LLM agent", () => {
    expect(TOOL_AGENTS.rks_governor_end).toEqual([]);
    expect(agentsForToolCall("rks_governor_end")).toEqual([]);
    expect(agentsForToolCall("mcp__rks__rks_governor_end")).toEqual([]);
  });

  it("governor subagent and child permissions admit the tool", () => {
    expect(read(".claude/agents/governor.md")).toContain("  - mcp__rks__rks_governor_end");
    expect(CHILD_RKS_ALLOW_TOOLS).toContain("mcp__rks__rks_governor_end");
    expect(Object.keys(CHILD_RKS_PROMPT_TOOLS)).not.toContain("mcp__rks__rks_governor_end");
  });

  it("ops, release and research skills instruct the end call after their last other MCP call", () => {
    expect(read(".claude/skills/ops/SKILL.md")).toContain("rks_governor_end");
    const rel = read(".claude/skills/release/SKILL.md");
    const endAt = rel.indexOf("rks_governor_end");
    expect(endAt).toBeGreaterThan(rel.indexOf("If any check fails, it returns"));
    expect(endAt).toBeLessThan(rel.indexOf("### Step 4: Report result"));
    const res = read(".claude/skills/research/SKILL.md");
    const rEnd = res.indexOf("rks_governor_end");
    expect(rEnd).toBeGreaterThan(-1);
    expect(rEnd).toBeLessThan(res.indexOf("3. Present the answer directly"));
  });
});
