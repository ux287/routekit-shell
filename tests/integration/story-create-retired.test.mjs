// CREATE FILE: tests/integration/story-create-retired.test.mjs
/**
 * backlog.fix.story-create-tokenless-backlog-write
 *
 * rks_story_create is retired (Option C). It is not advertised, has no handler, is not in
 * UNPROTECTED_TOOL_NAMES, has no TOOL_TO_AGENT_MAP entry, and a call to the removed name, with or
 * without a token, writes nothing under the project's notes/.
 *
 * Harness: tests/integration/dendron-update-field-autoroute-refusal.test.mjs. Token validation is
 * skipped under NODE_ENV=test / RKS_TEST_MODE=1, so each armed call forces NODE_ENV=production and
 * deletes RKS_SKIP_PREFLIGHT and RKS_TEST_MODE, restoring them in finally. HOME, USERPROFILE and
 * XDG_CONFIG_HOME point at a temp dir under os.tmpdir() for the whole file.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

// runAgent is stubbed (never a real LLM run) and spied, so "not auto-routed" is asserted directly.
const runAgentSpy = vi.hoisted(() => vi.fn(async () => ({ ok: true, output: { stub: true } })));
vi.mock("../../packages/mcp-rks/src/agents/runner.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  runAgent: runAgentSpy,
}));
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOOL = "rks_story_create";
const PROJECT_ID = "routekit-shell-core";
const ENV_KEYS = ["ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID", "HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "story-create-retired-"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "story-create-retired-home-"));
process.env.ROUTEKIT_PROJECT_ROOT = repo;
process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = path.join(home, ".config");

const { createServer, TOOL_TO_AGENT_MAP } = await import("../../packages/mcp-rks/src/server.mjs");
const { createSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
const { UNPROTECTED_TOOL_NAMES } = await import("../../packages/mcp-rks/src/shared/admission-table.mjs");
const { CHILD_RKS_ALLOW_TOOLS } = await import("../../packages/cli/src/project/child-permissions.mjs");

const notesDir = () => path.join(repo, "notes");
const listNotes = () => fs.readdirSync(notesDir()).sort();
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const textOf = (r) => r?.content?.[0]?.text ?? "";
const restoreEnv = (key, value) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

async function connect() {
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

async function armedCall(name, args) {
  const client = await connect();
  const prev = {
    NODE_ENV: process.env.NODE_ENV,
    RKS_SKIP_PREFLIGHT: process.env.RKS_SKIP_PREFLIGHT,
    RKS_TEST_MODE: process.env.RKS_TEST_MODE,
  };
  process.env.NODE_ENV = "production";
  delete process.env.RKS_SKIP_PREFLIGHT;
  delete process.env.RKS_TEST_MODE;
  try {
    return { result: await client.callTool({ name, arguments: args }), error: null };
  } catch (error) {
    return { result: null, error };
  } finally {
    for (const [k, v] of Object.entries(prev)) restoreEnv(k, v);
    await client.close().catch(() => {});
  }
}

function filesUnder(rel) {
  const out = [];
  const stack = [path.join(REPO_ROOT, rel)];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

const CATALOG = "templates/base/notes/agents.governor.prompt.md";
const DOCS = [
  CATALOG,
  "templates/base/notes/how-to.rks.write-backlog-stories.md",
  "templates/base/notes/how-to.write-backlog-stories.md",
  "notes/how-to.rks.write-backlog-stories.md",
  "notes/how-to.write-backlog-stories.md",
  "notes/playbooks.delivery.md",
  "notes/public.guide.notes-structure.md",
];

beforeAll(() => {
  fs.mkdirSync(path.join(repo, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(repo, "routekit"), { recursive: true });
  fs.mkdirSync(notesDir(), { recursive: true });
  fs.writeFileSync(path.join(repo, ".rks", "project.json"),
    JSON.stringify({ id: PROJECT_ID, root: repo, kgFile: "routekit/kg.yaml", notes: { vaultPath: "notes" } }, null, 2));
  fs.writeFileSync(path.join(repo, "routekit", "kg.yaml"), "project: fixture\n");
  fs.writeFileSync(path.join(notesDir(), "fixture.seed.md"), "seed note\n");
});

afterAll(() => {
  for (const key of ENV_KEYS) restoreEnv(key, savedEnv[key]);
  for (const dir of [repo, home]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

describe("rks_story_create is retired", () => {
  it("tools/list does not advertise rks_story_create", async () => {
    const client = await connect();
    let names;
    try {
      const { tools } = await client.listTools();
      names = tools.map((t) => t.name);
    } finally {
      await client.close().catch(() => {});
    }
    expect(names).toContain("rks_templates_list");
    expect(names).not.toContain(TOOL);
  });

  it("handlers/planner.mjs holds no rks_story_create handler and no STORY_TEMPLATES", () => {
    const src = readRepo("packages/mcp-rks/src/server/handlers/planner.mjs");
    expect(src).toContain("registerHandler(\"rks_refine\"");
    expect(src).not.toContain(TOOL);
    expect(src).not.toContain("STORY_TEMPLATES");
  });

  it("UNPROTECTED_TOOL_NAMES does not contain rks_story_create", () => {
    expect([...UNPROTECTED_TOOL_NAMES]).toContain("rks_templates_list");
    expect([...UNPROTECTED_TOOL_NAMES]).not.toContain(TOOL);
  });

  it("TOOL_TO_AGENT_MAP has no rks_story_create key and server.mjs has no rks_story_create text", () => {
    expect(Object.keys(TOOL_TO_AGENT_MAP).length).toBeGreaterThan(0);
    expect(Object.prototype.hasOwnProperty.call(TOOL_TO_AGENT_MAP, TOOL)).toBe(false);
    const src = readRepo("packages/mcp-rks/src/server.mjs");
    expect(src).toContain("TOOL_TO_AGENT_MAP");
    expect(src).not.toContain(TOOL);
  });

  it("a tokenless rks_story_create call is refused unauthorized, is not auto-routed and writes no note", async () => {
    runAgentSpy.mockClear();
    const before = listNotes();
    const { result, error } = await armedCall(TOOL, { projectId: PROJECT_ID, name: "retired-probe", title: "Probe" });
    expect(error).toBeNull();
    const body = textOf(result);
    const parsed = JSON.parse(body);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("unauthorized");
    expect(Object.prototype.hasOwnProperty.call(parsed, "_autoRouted")).toBe(false);
    expect(body).not.toContain("_autoRouted");
    expect(runAgentSpy).not.toHaveBeenCalled();
    expect(listNotes()).toEqual(before);
    expect(fs.existsSync(path.join(notesDir(), "backlog.feat.retired-probe.md"))).toBe(false);
  });

  it("a rks_story_create call with a valid open-flow token is refused and writes no note", async () => {
    const before = listNotes();
    const { token } = createSession({ projectId: PROJECT_ID, flowType: "open" });
    let outcome;
    try {
      outcome = await armedCall(TOOL, { projectId: PROJECT_ID, name: "retired-tokened", _governorToken: token });
    } finally {
      endSession(token);
    }
    const body = outcome.error ? String(outcome.error?.message ?? outcome.error) : textOf(outcome.result);
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    const refused = outcome.error !== null || outcome.result?.isError === true || parsed?.ok === false;
    expect(parsed?.ok).not.toBe(true);
    expect(refused, body).toBe(true);
    expect(listNotes()).toEqual(before);
    expect(fs.existsSync(path.join(notesDir(), "backlog.feat.retired-tokened.md"))).toBe(false);
  });

  it("the child-project allow list does not contain mcp__rks__rks_story_create", () => {
    expect(CHILD_RKS_ALLOW_TOOLS).toContain("mcp__rks__rks_stash");
    expect(CHILD_RKS_ALLOW_TOOLS).not.toContain("mcp__rks__rks_story_create");
  });

  it("no file under packages/mcp-rks/src or packages/cli/src contains rks_story_create", () => {
    const files = [...filesUnder("packages/mcp-rks/src"), ...filesUnder("packages/cli/src")];
    expect(files.length).toBeGreaterThan(0);
    const offenders = files
      .filter((f) => fs.readFileSync(f, "utf8").includes(TOOL))
      .map((f) => path.relative(REPO_ROOT, f));
    expect(offenders).toEqual([]);
  });

  it("the seven docs no longer name rks_story_create and each re-routed doc names the PO Governor and dendron_create_note", () => {
    const missingFiles = DOCS.filter((rel) => !fs.existsSync(path.join(REPO_ROOT, rel)));
    expect(missingFiles).toEqual([]);
    const naming = DOCS.filter((rel) => readRepo(rel).includes(TOOL));
    expect(naming).toEqual([]);
    expect(readRepo(CATALOG)).not.toContain("| Story Create |");
    const notRerouted = DOCS.filter((rel) => rel !== CATALOG).filter((rel) =>
      !readRepo(rel).split("\n").some((line) => line.includes("PO Governor") && line.includes("dendron_create_note")));
    expect(notRerouted).toEqual([]);
  });
});
