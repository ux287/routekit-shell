// CREATE FILE: tests/integration/tokenless-write-agents-autoroute-refusal.test.mjs
/**
 * backlog.fix.tokenless-autoroute-write-agents-unmapped
 *
 * A tokenless call to rks_cycle_complete, rks_resolve_conflict or rks_validate_story used to be
 * auto-routed to the cycle-complete, recovery or story agent, built with no writeGuard. After the
 * fix the three tools have no TOOL_TO_AGENT_MAP entry, so a tokenless call is refused
 * (unauthorizedResponse) and no agent runs. Tokened and supplied-invalid behaviour is unchanged.
 *
 * Harness: tests/integration/dendron-update-field-autoroute-refusal.test.mjs. The token gate is
 * skipped under NODE_ENV=test / RKS_TEST_MODE=1, so each call forces NODE_ENV=production and unsets
 * RKS_SKIP_PREFLIGHT and RKS_TEST_MODE, restoring them in finally. runAgent is a spy, and a
 * still-mapped tool (dendron_read_note) is the positive control that the spy sees the agent path.
 * The cycle-complete, resolve-conflict and validate-story entry points are mocked so a tokened
 * call can never touch a real repository. HOME, USERPROFILE and XDG_CONFIG_HOME point under
 * os.tmpdir() before server.mjs is imported. No subprocess is spawned.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";

const h = vi.hoisted(() => ({
  runAgent: vi.fn(async () => ({ ok: true, output: { stub: true } })),
  runCycleComplete: vi.fn(async () => ({ ok: true, via: "runCycleComplete" })),
  runResolveConflict: vi.fn(async () => ({ ok: true, via: "runResolveConflict" })),
  validateStory: vi.fn(async () => ({ ok: true, via: "validateStory" })),
}));
vi.mock("../../packages/mcp-rks/src/agents/runner.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runAgent: (...a) => h.runAgent(...a),
}));
vi.mock("../../packages/mcp-rks/src/server/git-tools.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runCycleComplete: (...a) => h.runCycleComplete(...a),
  runResolveConflict: (...a) => h.runResolveConflict(...a),
}));
vi.mock("../../packages/mcp-rks/src/server/story-validator-v2.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  validateStory: (...a) => h.validateStory(...a),
}));

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const PROJECT_ID = "write-agents-autoroute-fixture";
const STORY = "backlog.fixture-write-agents";
const CONTROL_NOTE = "fixture.control-note";
const TOOLS = ["rks_cycle_complete", "rks_resolve_conflict", "rks_validate_story"];
const UNMAPPED_AGENTS = ["cycle-complete", "recovery", "story"];
const CALL_ARGS = {
  rks_cycle_complete: { projectId: PROJECT_ID, problemId: STORY },
  rks_resolve_conflict: { projectId: PROJECT_ID, strategy: "theirs" },
  rks_validate_story: { projectId: PROJECT_ID, problemId: STORY },
};
const SAVED_KEYS = ["ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID", "HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
const saved = Object.fromEntries(SAVED_KEYS.map((k) => [k, process.env[k]]));

const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "write-agents-autoroute-")));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "write-agents-autoroute-home-")));
fs.mkdirSync(path.join(home, ".config"), { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
process.env.ROUTEKIT_PROJECT_ROOT = repo;
process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;

const notesDir = path.join(repo, "notes");
const storyPath = path.join(notesDir, `${STORY}.md`);
fs.mkdirSync(path.join(repo, ".rks"), { recursive: true });
fs.mkdirSync(path.join(repo, "routekit"), { recursive: true });
fs.mkdirSync(notesDir, { recursive: true });
fs.writeFileSync(path.join(repo, ".rks", "project.json"),
  JSON.stringify({ id: PROJECT_ID, root: repo, kgFile: "routekit/kg.yaml", notes: { vaultPath: "notes" } }, null, 2));
fs.writeFileSync(path.join(repo, "routekit", "kg.yaml"), "project: fixture\n");
fs.writeFileSync(storyPath, `---\nid: "${STORY}"\ntitle: "Fixture story"\nstatus: "not-implemented"\nphase: "draft"\n---\n\n## Body\n`);
fs.writeFileSync(path.join(notesDir, `${CONTROL_NOTE}.md`), `---\nid: "${CONTROL_NOTE}"\ntitle: "Control"\n---\n\n## Body\n`);

const { createServer, TOOL_TO_AGENT_MAP } = await import("../../packages/mcp-rks/src/server.mjs");
const { createSession, endSession, getSession, setProjectRoot } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
// Session persistence goes to the fixture, never to the real repository's .rks/.
setProjectRoot(repo);

const ARMED_KEYS = ["NODE_ENV", "RKS_SKIP_PREFLIGHT", "RKS_TEST_MODE"];

async function callTool(name, args) {
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const prev = Object.fromEntries(ARMED_KEYS.map((k) => [k, process.env[k]]));
  process.env.NODE_ENV = "production";
  delete process.env.RKS_SKIP_PREFLIGHT;
  delete process.env.RKS_TEST_MODE;
  try {
    const r = await client.callTool({ name, arguments: args });
    return r?.content?.[0]?.text ?? "";
  } finally {
    for (const k of ARMED_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    await client.close().catch(() => {});
  }
}

const notesListing = () => fs.readdirSync(notesDir).sort();

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockClear();
});

afterAll(() => {
  for (const k of SAVED_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe("tokenless write-agent tools are not auto-routed", () => {
  it("TOOL_TO_AGENT_MAP has no entry for the three tools and none routes to the story, recovery or cycle-complete agent", () => {
    expect(TOOLS.filter((t) => Object.prototype.hasOwnProperty.call(TOOL_TO_AGENT_MAP, t))).toEqual([]);
    const routed = Object.entries(TOOL_TO_AGENT_MAP)
      .filter(([, v]) => UNMAPPED_AGENTS.includes(v?.agent))
      .map(([k]) => k);
    expect(routed).toEqual([]);
  });

  it("positive control, a still-mapped tool called tokenless reaches runAgent once", async () => {
    const body = await callTool("dendron_read_note", { projectId: PROJECT_ID, filename: CONTROL_NOTE });
    expect(body).toContain("_autoRouted");
    expect(h.runAgent).toHaveBeenCalledTimes(1);
  });

  it("a tokenless rks_cycle_complete is refused unauthorized, runs no agent and leaves the named story note in place and unchanged", async () => {
    const before = fs.readFileSync(storyPath, "utf8");
    const listing = notesListing();
    const body = await callTool("rks_cycle_complete", CALL_ARGS.rks_cycle_complete);
    const parsed = JSON.parse(body);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("unauthorized");
    expect(parsed.tokenStatus).toBe("missing");
    expect(body, "a tokenless rks_cycle_complete was handed to the cycle-complete agent").not.toContain("_autoRouted");
    expect(h.runAgent).not.toHaveBeenCalled();
    expect(h.runCycleComplete).not.toHaveBeenCalled();
    expect(fs.readFileSync(storyPath, "utf8")).toBe(before);
    expect(notesListing()).toEqual(listing);
  });

  it("a tokenless rks_validate_story is refused unauthorized, runs no agent and leaves the story phase unchanged", async () => {
    const before = fs.readFileSync(storyPath, "utf8");
    const body = await callTool("rks_validate_story", CALL_ARGS.rks_validate_story);
    const parsed = JSON.parse(body);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("unauthorized");
    expect(parsed.tokenStatus).toBe("missing");
    expect(body, "a tokenless rks_validate_story was handed to the story agent").not.toContain("_autoRouted");
    expect(h.runAgent).not.toHaveBeenCalled();
    expect(h.validateStory).not.toHaveBeenCalled();
    const after = fs.readFileSync(storyPath, "utf8");
    expect(after).toBe(before);
    expect(after).toMatch(/^phase: "draft"$/m);
  });

  it("a tokenless rks_resolve_conflict is refused unauthorized and runs no agent", async () => {
    const body = await callTool("rks_resolve_conflict", CALL_ARGS.rks_resolve_conflict);
    const parsed = JSON.parse(body);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("unauthorized");
    expect(parsed.tokenStatus).toBe("missing");
    expect(body, "a tokenless rks_resolve_conflict was handed to the recovery agent").not.toContain("_autoRouted");
    expect(h.runAgent).not.toHaveBeenCalled();
    expect(h.runResolveConflict).not.toHaveBeenCalled();
  });

  it("a supplied-invalid token on each of the three tools is refused unauthorized with no auto-route", async () => {
    const observed = [];
    for (const tool of TOOLS) {
      const body = await callTool(tool, { ...CALL_ARGS[tool], _governorToken: randomUUID() });
      const parsed = JSON.parse(body);
      observed.push([tool, parsed.error, parsed.tokenStatus, body.includes("_autoRouted")]);
    }
    expect(observed).toHaveLength(3);
    expect(observed).toEqual(TOOLS.map((t) => [t, "unauthorized", "not_found_or_expired", false]));
    expect(h.runAgent).not.toHaveBeenCalled();
  });

  it("a valid-token rks_cycle_complete from a ship session at merging still reaches its registered handler", async () => {
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "ship" });
    getSession(token).state = "merging";
    let body;
    try {
      body = await callTool("rks_cycle_complete", { projectId: PROJECT_ID, _governorToken: token });
    } finally {
      endSession(token);
    }
    expect(body).not.toContain("_autoRouted");
    expect(JSON.parse(body)).toMatchObject({ ok: true, via: "runCycleComplete" });
    expect(h.runCycleComplete).toHaveBeenCalledTimes(1);
    expect(h.runAgent).not.toHaveBeenCalled();
  });

  it("valid-token rks_validate_story and rks_resolve_conflict are decided without the auto-route map", async () => {
    // No chain state of any flow admits either tool (neither name appears under packages/mcp-rks/src/shared),
    // so a valid token is refused chain_violation by the chain gate today and after this story; the story adds
    // no admission. A chain_violation also proves the token was valid: a not-found token is refused unauthorized.
    const UNADMITTED = ["rks_validate_story", "rks_resolve_conflict"];
    expect(UNADMITTED).toHaveLength(2);
    const before = fs.readFileSync(storyPath, "utf8");
    const results = [];
    for (const tool of UNADMITTED) {
      // A fresh open-flow session per tool, so one refusal cannot change the state the next call is judged in.
      const { token } = createSession({ projectId: PROJECT_ID, flowType: "open" });
      try {
        const body = await callTool(tool, { ...CALL_ARGS[tool], _governorToken: token });
        const parsed = JSON.parse(body);
        results.push({ tool, ok: parsed.ok, error: parsed.error, autoRouted: body.includes("_autoRouted") });
      } finally {
        endSession(token);
      }
    }
    expect(results).toEqual(UNADMITTED.map((tool) => ({ tool, ok: false, error: "chain_violation", autoRouted: false })));
    expect(h.runAgent).not.toHaveBeenCalled();
    expect(h.validateStory).not.toHaveBeenCalled();
    expect(h.runResolveConflict).not.toHaveBeenCalled();
    expect(fs.readFileSync(storyPath, "utf8")).toBe(before);
  });
});
