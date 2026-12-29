// backlog.fix.approved-story-refine-to-planner-note (part 1): a <storyId>.planner-note note is never treated as a story.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { isPlannerNoteId, plannerNoteIdFor, PLANNER_NOTE_SUFFIX } from "../../packages/mcp-rks/src/shared/planner-note.mjs";
import { createStoryAgent } from "../../packages/mcp-rks/src/agents/story.mjs";
import { createDeliveryAgent } from "../../packages/mcp-rks/src/agents/delivery.mjs";
import { createDendronAgent } from "../../packages/mcp-rks/src/agents/dendron.mjs";
import { handleBacklogCommand } from "../../packages/cli/src/cli/backlog.js";
import { listReleaseCandidates } from "../../packages/mcp-rks/src/server/git/git-release.mjs";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerDendronHandlers } from "../../packages/mcp-rks/src/server/handlers/dendron.mjs";
import { executeDendronCreateNoteVerbatim } from "../../packages/mcp-rks/src/server.mjs";

vi.mock("@routekit/rag/tools");

const SAMPLE = "backlog.fix.sample";
const CHILD = "backlog.fix.sample.02-gate";
const PLANNER = "backlog.fix.sample.planner-note";
const ENV_KEYS = ["ROUTEKIT_PROJECT_ROOT", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR"];
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOKS = path.join(REPO, "packages", "hooks");
const TEMPLATE_HOOKS = path.join(REPO, "templates", "generic", ".routekit", "hooks");
const GUARDED = "guarded/keep.txt";

let savedEnv;
let roots;

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-note-"));
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.mkdirSync(path.join(root, ".rks", "prompts"), { recursive: true });
  roots.push(root);
  return root;
}

function writeNote(root, id, phase) {
  const text = [
    "---",
    `id: "${id}"`,
    `title: "${id}"`,
    "desc: \"fixture\"",
    "status: \"not-implemented\"",
    `phase: "${phase}"`,
    "---",
    "",
    "Fixture body.",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(root, "notes", `${id}.md`), text, "utf8");
}

function seed(phase) {
  const root = makeRoot();
  for (const id of [SAMPLE, CHILD, PLANNER]) writeNote(root, id, phase);
  return root;
}

function frontmatterOf(file) {
  const raw = fs.readFileSync(file, "utf8");
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1] : "";
}

const hasDraftPhase = (file) => /^phase:\s*["']?draft["']?\s*$/m.test(frontmatterOf(file));
const hasAnyPhase = (file) => /^phase:/m.test(frontmatterOf(file));
const noteFile = (root, id) => path.join(root, "notes", `${id}.md`);
const tool = (config, name) => config.tools.find((t) => t.name === name);

async function outcomeOf(fn) {
  try {
    return { threw: false, value: await fn() };
  } catch (error) {
    return { threw: true, error };
  }
}

const isRefusal = (o) => o.threw || o.value?.isError === true || o.value?.ok === false;

function handlerSchemas() {
  const loose = z.object({}).passthrough();
  return {
    createNoteSchema: z.object({
      filename: z.string(),
      title: z.string().optional(),
      desc: z.string().optional(),
      content: z.string().optional(),
      testFile: z.string().optional(),
    }),
    fixFrontmatterSchema: loose,
    validateSchemaSchema: loose,
    editNoteSchema: loose,
    updateFieldSchema: loose,
    updateFieldsSchema: loose,
    markImplementedSchema: loose,
    renameNoteSchema: loose,
  };
}

function handlerHelpers(notesDir) {
  return {
    getDendronContext: vi.fn(() => ({ notesDir })),
    assertNotesDir: vi.fn(),
    notePathFromFilename: vi.fn((dir, filename) => path.join(dir, `${filename}.md`)),
    commitDendronWriteResult: vi.fn(async (arg) => ({ ...(arg && arg.innerResult), stubCommit: true })),
  };
}

function createViaHandler(root, filename) {
  const r = createHandlerRegistry();
  registerDendronHandlers(r, handlerSchemas(), handlerHelpers(path.join(root, "notes")));
  const args = { filename, title: filename, content: "body" };
  const ctx = Object.freeze({ tool: "dendron_create_note", args, activeToken: "t", governorToken: "t" });
  return r.lookupHandler("dendron_create_note")(args, ctx);
}

function pointServerAt(root) {
  fs.writeFileSync(
    path.join(root, ".rks", "project.json"),
    JSON.stringify({ id: "planner-note-test", root, notesDir: "notes" }),
    "utf8",
  );
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.DENDRON_VAULT_PATH = path.join(root, "notes");
}

function createViaServerHelper(filename) {
  return executeDendronCreateNoteVerbatim({ filename, title: filename, content: "body" });
}

async function runCliList(root) {
  const lines = [];
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(process, "exit").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation((s) => {
    lines.push(String(s));
  });
  await handleBacklogCommand({ sub: "list", kv: {}, SHELL_ROOT: root });
  vi.restoreAllMocks();
  const json = lines.find((l) => l.trim().startsWith("{"));
  return JSON.parse(json).items.map((i) => i.slug);
}

beforeEach(() => {
  roots = [];
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

describe("isPlannerNoteId", () => {
  it("is true for a final .planner-note segment, as an id or a filename", () => {
    expect(PLANNER_NOTE_SUFFIX).toBe(".planner-note");
    expect(isPlannerNoteId(PLANNER)).toBe(true);
    expect(isPlannerNoteId(`${PLANNER}.md`)).toBe(true);
  });

  it("is false for backlog.fix.planner-note-steps, story ids, child ids and non-strings", () => {
    expect(isPlannerNoteId("backlog.fix.planner-note-steps")).toBe(false);
    expect(isPlannerNoteId(SAMPLE)).toBe(false);
    expect(isPlannerNoteId(`${CHILD}.md`)).toBe(false);
    expect(isPlannerNoteId(undefined)).toBe(false);
    expect(isPlannerNoteId(42)).toBe(false);
  });

  it("plannerNoteIdFor appends the .planner-note suffix to a story id", () => {
    expect(plannerNoteIdFor(SAMPLE)).toBe(PLANNER);
    expect(isPlannerNoteId(plannerNoteIdFor(CHILD))).toBe(true);
  });
});

describe("story listers", () => {
  it("story agent list_stories omits the planner note and keeps the controls", async () => {
    const root = seed("ready");
    const agent = createStoryAgent({ projectId: "t", storyId: SAMPLE, projectRoot: root });
    const res = await tool(agent, "list_stories").execute({});
    const ids = res.stories.map((s) => s.id);
    expect(ids).toContain(SAMPLE);
    expect(ids).toContain(CHILD);
    expect(ids).not.toContain(PLANNER);
  });

  it("delivery agent list_ready_stories omits the planner note and keeps the controls", async () => {
    const root = seed("ready");
    const agent = createDeliveryAgent({ projectId: "t", title: "T", projectRoot: root });
    const res = await tool(agent, "list_ready_stories").execute({});
    const ids = res.stories.map((s) => s.id);
    expect(ids).toContain(SAMPLE);
    expect(ids).toContain(CHILD);
    expect(ids).not.toContain(PLANNER);
  });

  it("CLI backlog list omits the planner note and keeps the controls", async () => {
    const root = seed("ready");
    const slugs = await runCliList(root);
    expect(slugs).toContain("fix.sample");
    expect(slugs).toContain("fix.sample.02-gate");
    expect(slugs).not.toContain("fix.sample.planner-note");
  });
});

describe("release candidates", () => {
  it("listReleaseCandidates omits an integrated planner note and keeps the integrated controls", () => {
    const root = seed("integrated");
    const ids = listReleaseCandidates(root).map((c) => c.storyId);
    expect(ids).toContain(SAMPLE);
    expect(ids).toContain(CHILD);
    expect(ids).not.toContain(PLANNER);
  });
});

describe("create paths", () => {
  it("dendron agent create writes no phase on a planner note and phase draft on the controls", async () => {
    const root = makeRoot();
    const agent = createDendronAgent({ projectId: "t", request: "create notes", projectRoot: root });
    const create = tool(agent, "dendron_create");
    for (const id of [SAMPLE, CHILD, PLANNER]) {
      const res = await create.execute({ filename: id });
      expect(res.ok).toBe(true);
    }
    expect(hasDraftPhase(noteFile(root, SAMPLE))).toBe(true);
    expect(hasDraftPhase(noteFile(root, CHILD))).toBe(true);
    expect(fs.existsSync(noteFile(root, PLANNER))).toBe(true);
    expect(hasAnyPhase(noteFile(root, PLANNER))).toBe(false);
  });

  it("dendron_create_note handler refuses a planner-note id and writes nothing", async () => {
    const root = makeRoot();
    const outcome = await outcomeOf(() => createViaHandler(root, PLANNER));
    expect(isRefusal(outcome)).toBe(true);
    expect(fs.existsSync(noteFile(root, PLANNER))).toBe(false);
  });

  it("executeDendronCreateNoteVerbatim refuses a planner-note id and writes nothing", async () => {
    const root = makeRoot();
    pointServerAt(root);
    const outcome = await outcomeOf(() => createViaServerHelper(PLANNER));
    expect(isRefusal(outcome)).toBe(true);
    expect(fs.existsSync(noteFile(root, PLANNER))).toBe(false);
  });

  it("dendron_create_note handler and executeDendronCreateNoteVerbatim still write phase draft on the controls", async () => {
    const missing = [];
    const handlerRoot = makeRoot();
    for (const id of [SAMPLE, CHILD]) {
      await createViaHandler(handlerRoot, id);
      if (!hasDraftPhase(noteFile(handlerRoot, id))) missing.push(`handler:${id}`);
    }
    const serverRoot = makeRoot();
    pointServerAt(serverRoot);
    for (const id of [SAMPLE, CHILD]) {
      await createViaServerHelper(id);
      if (!hasDraftPhase(noteFile(serverRoot, id))) missing.push(`server:${id}`);
    }
    expect(missing).toEqual([]);
    expect(hasDraftPhase(noteFile(handlerRoot, SAMPLE))).toBe(true);
    expect(hasDraftPhase(noteFile(serverRoot, CHILD))).toBe(true);
  });
});

function writeMentionNote(root, id, withStatus) {
  const lines = ["---", `id: "${id}"`];
  if (withStatus) lines.push("status: \"not-implemented\"");
  lines.push("---", "", `### edit: ${GUARDED}`, "");
  fs.writeFileSync(path.join(root, "notes", `${id}.md`), lines.join("\n"), "utf8");
}

function hookRoot(withStory) {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".routekit", "scope-policy.yaml"),
    ["protected_paths:", "  - pattern: \"guarded/**\"", "    require: backlog_note", "    reason: fixture", ""].join("\n"),
    "utf8",
  );
  writeMentionNote(root, PLANNER, false);
  if (withStory) writeMentionNote(root, SAMPLE, true);
  return root;
}

function runHookIn(rel, root) {
  return spawnSync(process.execPath, [path.join(HOOKS, rel)], {
    cwd: root,
    input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: path.join(root, GUARDED), content: "x" } }),
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ROUTEKIT_PROJECT_ROOT: root, RKS_GUARDRAILS: "on" },
  });
}

function directWrites(root) {
  const dir = path.join(root, ".rks", "telemetry");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^events-.*\.jsonl$/.test(f))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)))
    .filter((r) => r.type === "dispatcher.direct_write");
}

describe("hook scanners", () => {
  it("enforce-plan-scope: a planner note does not unblock a protected path, and a story note still does", () => {
    const plannerOnly = runHookIn("write/enforce-plan-scope.mjs", hookRoot(false));
    expect(plannerOnly.status).toBe(2);
    expect(plannerOnly.stderr).toContain("protected path requires backlog note first");
    const withStory = runHookIn("write/enforce-plan-scope.mjs", hookRoot(true));
    expect(withStory.status).toBe(0);
    expect(withStory.stderr).toContain(`Note: ${SAMPLE}.md`);
  });

  it("track-write-telemetry: a planner note is never the write authority, and a story note still is", () => {
    const plannerRoot = hookRoot(false);
    runHookIn("system/track-write-telemetry.mjs", plannerRoot);
    const plannerWrites = directWrites(plannerRoot);
    expect(plannerWrites).toHaveLength(1);
    expect(plannerWrites[0].payload.authority).toBe("untracked");
    expect(plannerWrites[0].payload.authoritySource).toBe(null);
    const storyRoot = hookRoot(true);
    runHookIn("system/track-write-telemetry.mjs", storyRoot);
    const storyWrites = directWrites(storyRoot);
    expect(storyWrites).toHaveLength(1);
    expect(storyWrites[0].payload.authority).toBe("fix.sample");
    expect(storyWrites[0].payload.authoritySource).toBe("backlog-match");
  });

  it("the template copies of both hooks match packages/hooks byte for byte", () => {
    const drifted = [];
    for (const rel of ["write/enforce-plan-scope.mjs", "system/track-write-telemetry.mjs"]) {
      const source = fs.readFileSync(path.join(HOOKS, rel), "utf8");
      const copy = path.join(TEMPLATE_HOOKS, rel);
      if (!fs.existsSync(copy) || fs.readFileSync(copy, "utf8") !== source) drifted.push(rel);
    }
    expect(drifted).toEqual([]);
    expect(fs.readFileSync(path.join(HOOKS, "write", "enforce-plan-scope.mjs"), "utf8")).toContain(".planner-note.md");
    expect(fs.readFileSync(path.join(HOOKS, "system", "track-write-telemetry.mjs"), "utf8")).toContain(".planner-note.md");
  });
});
