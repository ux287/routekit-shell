/**
 * backlog.fix.governed-checkout-route-on-subscription — an untokened rks_checkout redirect
 * must name a route that runs on the subscription credential: the /ops skill and its
 * deterministic, tokened rks_checkout. Not the LLM git agent, which refuses there with
 * api_backend_only. Every other redirected git tool keeps today's routing.
 *
 * ANTI-VACUITY — SPAWN THE CANONICAL PATH BY HARDCODED PATH (precedent:
 * tests/unit/stash-redirect-routing-target.test.mjs). runHook/resolveHookByName would
 * resolve the deployed copy, which during a guardrails-off build is .routekit/hooks.bak.
 *
 * Run:
 *   npx vitest run --config vitest.config.unit.mjs tests/unit/checkout-redirect-ops-route.test.mjs
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REL = "write/redirect-git-tools-to-agent.mjs";
// Canonical source, never the deployed copy. See the ANTI-VACUITY note above.
const HOOK = path.join(PROJECT_ROOT, "packages/hooks", REL);
const TEMPLATE_COPY = path.join(PROJECT_ROOT, "templates/generic/.routekit/hooks", REL);
// The deployed copy lives in .routekit/hooks, or in .routekit/hooks.bak while guardrails are off.
const DEPLOYED_CANDIDATES = [
  path.join(PROJECT_ROOT, ".routekit/hooks", REL),
  path.join(PROJECT_ROOT, ".routekit/hooks.bak", REL),
];
const OPS_SKILL = path.join(PROJECT_ROOT, ".claude/skills/ops/SKILL.md");

let tmpProjectDir;
beforeAll(() => {
  expect(fs.existsSync(HOOK), "canonical hook source is missing — the scope is wrong").toBe(true);
  tmpProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-checkout-redirect-"));
});
afterAll(() => {
  try { fs.rmSync(tmpProjectDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function runHookOn(toolName, toolInput = {}, guardrails = "on") {
  const result = spawnSync("node", [HOOK], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: tmpProjectDir, RKS_GUARDRAILS: guardrails, RKS_PROJECT_ID: "test-project" },
  });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function redirectFor(toolName, toolInput = { projectId: "test-project" }) {
  const r = runHookOn(toolName, toolInput);
  expect(r.status).toBe(0);
  expect(r.stdout.trim().length, `no redirect output for ${toolName}; stderr: ${r.stderr}`).toBeGreaterThan(0);
  return JSON.parse(r.stdout).hookSpecificOutput;
}

describe("untokened rks_checkout routes to the ops flow", () => {
  it("denies an untokened rks_checkout", () => {
    const out = redirectFor("mcp__rks__rks_checkout", { projectId: "test-project", branch: "staging" });
    expect(out.permissionDecision).toBe("deny");
  });

  it("names rks_governor_init with flowType ops, the /ops skill and rks_checkout", () => {
    const out = redirectFor("mcp__rks__rks_checkout", { projectId: "test-project", branch: "staging" });
    const text = `${out.permissionDecisionReason}\n${out.additionalContext}`;
    expect(out.additionalContext).toContain("  agent: mcp__rks__rks_governor_init");
    expect(out.additionalContext).toMatch(/"flowType":"ops"/);
    expect(text).toContain("/ops");
    expect(text).toContain("rks_checkout");
  });

  it("does not name mcp__rks__rks_agent_git", () => {
    const out = redirectFor("mcp__rks__rks_checkout", { projectId: "test-project", branch: "staging" });
    expect(`${out.permissionDecisionReason}\n${out.additionalContext}`).not.toContain("mcp__rks__rks_agent_git");
  });
});

describe("every other redirected tool keeps today's routing", () => {
  const OTHERS = [
    ["mcp__rks__rks_git_commit", "git commit"],
    ["mcp__rks__rks_git_branch", "git branch"],
    ["mcp__rks__rks_git_merge", "git merge"],
    ["mcp__rks__rks_git_state", "git state"],
    ["mcp__rks__rks_restore", "git restore"],
    ["mcp__rks__rks_cherry_pick", "git cherry-pick"],
    ["mcp__rks__rks_tag", "git tag"],
  ];

  it("git_commit, git_branch, git_merge, git_state, restore, cherry_pick and tag still route to the git agent unchanged", () => {
    // Collect every mismatch, then assert once outside the loop, so a failure names every
    // tool that drifted rather than stopping at the first.
    const bad = [];
    for (const [tool, desc] of OTHERS) {
      const out = redirectFor(tool);
      const ctx = String(out.additionalContext ?? "");
      if (out.permissionDecision !== "deny") bad.push(`${tool}: permissionDecision ${out.permissionDecision}`);
      if (out.permissionDecisionReason !== `${desc} redirected to Git Agent. Do not call ${tool} directly.`) {
        bad.push(`${tool}: reason ${out.permissionDecisionReason}`);
      }
      if (!ctx.includes("  agent: mcp__rks__rks_agent_git")) bad.push(`${tool}: agent line missing`);
      if (!ctx.includes(`  params: ${JSON.stringify({ projectId: "test-project", request: desc })}`)) bad.push(`${tool}: params line missing`);
      if (!ctx.includes("Launch a Governor — it will use rks_agent_git for git operations.")) bad.push(`${tool}: instruction missing`);
      if (/"flowType":"ops"/.test(ctx)) bad.push(`${tool}: routed to the ops flow`);
    }
    expect(bad).toEqual([]);
  });

  it("rks_stash keeps today's tokened-stash routing", () => {
    const out = redirectFor("mcp__rks__rks_stash");
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toBe(
      "git stash must go through the tokened rks_stash tool, not the Git Agent — the agent cannot create a stash and cannot register an auto-pop. Do not call mcp__rks__rks_stash without a Governor session.",
    );
    expect(out.additionalContext).toContain("  agent: mcp__rks__rks_governor_init");
    expect(out.additionalContext).toContain(`  params: ${JSON.stringify({ projectId: "test-project" })}`);
    expect(out.additionalContext).toContain("Call rks_governor_init to obtain a session token, then call rks_stash with _governorToken.");
    expect(out.additionalContext).toContain("That path registers an auto-pop so the stash cannot be abandoned when the session ends.");
  });
});

describe("exempt paths stay silent", () => {
  it("a tokened rks_checkout exits 0 with no output", () => {
    const r = runHookOn("mcp__rks__rks_checkout", { projectId: "test-project", branch: "staging", _governorToken: "tok-123" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  it("an untokened rks_checkout with RKS_GUARDRAILS=off is still denied", () => {
    const r = runHookOn("mcp__rks__rks_checkout", { projectId: "test-project", branch: "staging" }, "off");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("hook copies are byte-identical", () => {
  it("the template and deployed copies equal the canonical source byte for byte", () => {
    const canonical = fs.readFileSync(HOOK);
    expect(fs.readFileSync(TEMPLATE_COPY).equals(canonical), "templates/generic copy differs").toBe(true);
    const deployed = DEPLOYED_CANDIDATES.find((p) => fs.existsSync(p));
    expect(deployed, "no deployed copy in .routekit/hooks or .routekit/hooks.bak").toBeTruthy();
    expect(fs.readFileSync(deployed).equals(canonical), `${deployed} differs`).toBe(true);
  });
});

describe("ops skill names rks_checkout as the branch switch", () => {
  const md = fs.readFileSync(OPS_SKILL, "utf8");

  it("every rks_checkout( line carries the sentinel projectId and _governorToken: TOKEN", () => {
    const lines = md.split("\n").filter((l) => l.includes("rks_checkout("));
    expect(lines.length).toBeGreaterThan(0);
    const bad = lines.filter((l) => !l.includes("projectId: '__RKS_SOURCE_PROJECT__'") || !l.includes("_governorToken: TOKEN"));
    expect(bad).toEqual([]);
  });

  it("instructs never to use rks_agent_git for a checkout", () => {
    expect(md).toMatch(/never use `?rks_agent_git`? for a checkout/i);
  });
});
