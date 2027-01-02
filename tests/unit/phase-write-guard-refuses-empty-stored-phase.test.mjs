// CREATE FILE: tests/unit/phase-write-guard-refuses-empty-stored-phase.test.mjs
/**
 * backlog.fix.phase-write-guard-refuses-empty-stored-phase
 *
 * A phase key that is present but null or empty is an unknown state and refuses every phase write
 * (reason phase_empty). A phase value that is not a string is refused under its own reason
 * (phase_value_not_a_string) before the note is read. Every refusal and allowance that existed stays.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@routekit/rag/tools");

import { runRagEmbed } from "@routekit/rag/tools";
import { PHASE_MACHINE } from "../../packages/mcp-rks/src/workflow/phases.mjs";
import { readCurrentPhase, phaseWriteRefusal } from "../../packages/mcp-rks/src/shared/phase-write-guard.mjs";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerDendronHandlers } from "../../packages/mcp-rks/src/server/handlers/dendron.mjs";
import { createDendronAgent } from "../../packages/mcp-rks/src/agents/dendron.mjs";
import { createResearchAgent } from "../../packages/mcp-rks/src/agents/research.mjs";

const ENV_KEYS = ["ROUTEKIT_PROJECT_ROOT", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR"];
const HOME_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
const tmpDirs = [];
let savedEnv;
let lastHelpers = null;

// The three spellings of a phase key that is present but holds nothing.
const EMPTY_PHASE_LINES = ["phase:", "phase: ~", 'phase: ""'];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-phase-empty-"));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.mocked(runRagEmbed).mockReset();
  vi.mocked(runRagEmbed).mockResolvedValue({ ok: true, indexed: 1 });
  savedEnv = Object.fromEntries([...ENV_KEYS, ...HOME_KEYS].map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  const home = tempDir();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  lastHelpers = null;
});

afterEach(() => {
  for (const k of [...ENV_KEYS, ...HOME_KEYS]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// A note whose first frontmatter block carries phaseLines (no phase key when empty).
function firstBlockNote(id, phaseLines = []) {
  return ["---", `id: "${id}"`, 'title: "Probe"', "updated: 1", "created: 1", ...phaseLines, "---", "", "body", ""].join("\n");
}

// A note with no first-block phase and a second block at the top of the body carrying phaseLines.
function secondBlockNote(id, phaseLines = []) {
  return ["---", `id: "${id}"`, 'title: "Probe"', "updated: 1", "created: 1", "---", "", "---", 'kind: "body-top"', ...phaseLines, "---", "", "body", ""].join("\n");
}

function writeNote(notesDir, id, text) {
  fs.mkdirSync(notesDir, { recursive: true });
  const file = path.join(notesDir, `${id}.md`);
  fs.writeFileSync(file, text, "utf8");
  return file;
}

function schemas() {
  const base = {
    updateFieldSchema: z.object({
      filename: z.string(),
      field: z.string(),
      value: z.union([z.string(), z.array(z.unknown())]),
      acknowledgeRemoval: z.boolean().optional(),
    }),
    updateFieldsSchema: z.object({
      filename: z.string(),
      fields: z.record(z.string(), z.union([z.string(), z.array(z.unknown())])),
      acknowledgeRemoval: z.boolean().optional(),
    }),
  };
  return new Proxy(base, { get: (t, k) => (k in t ? t[k] : z.object({}).passthrough()) });
}

async function callHandler(tool, args, notesDir) {
  const r = createHandlerRegistry();
  const helpers = {
    getDendronContext: vi.fn(() => ({ notesDir })),
    assertNotesDir: vi.fn(),
    notePathFromFilename: vi.fn((d, f) => path.join(d, `${f}.md`)),
    commitDendronWriteResult: vi.fn(async (arg) => ({ ...(arg && arg.innerResult), stubCommit: true })),
  };
  registerDendronHandlers(r, schemas(), helpers);
  lastHelpers = helpers;
  const ctx = Object.freeze({ tool, args, activeToken: null, governorToken: null });
  try {
    const res = await r.lookupHandler(tool)(args, ctx);
    return JSON.parse(res.content[0].text);
  } catch (err) {
    return { ok: false, thrown: true, message: String((err && err.message) || err) };
  }
}

function dendronAgentRoot() {
  const root = tempDir();
  fs.mkdirSync(path.join(root, ".rks", "prompts"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  return root;
}

function researchAgentRoot() {
  const root = tempDir();
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".rks", "project.json"),
    JSON.stringify({ projectId: "test-project", branches: { working: "staging", integration: "staging", production: "main" } }),
  );
  return root;
}

function updateTool(agent) {
  return agent.tools.find((t) => t.name === "dendron_update_field");
}

describe("readCurrentPhase reads a present but null or empty phase as unknown", () => {
  it("a first-block phase that is bare, tilde or an empty string returns phase_empty", () => {
    const got = EMPTY_PHASE_LINES.map((line) => {
      const r = readCurrentPhase(firstBlockNote("x", [line]));
      return { line, ok: r.ok, reason: r.reason };
    });
    expect(got).toEqual(EMPTY_PHASE_LINES.map((line) => ({ line, ok: false, reason: "phase_empty" })));
  });

  it("a body-top second-block phase that is bare, tilde or an empty string returns phase_empty when the first block has none", () => {
    const got = EMPTY_PHASE_LINES.map((line) => {
      const r = readCurrentPhase(secondBlockNote("x", [line]));
      return { line, ok: r.ok, reason: r.reason };
    });
    expect(got).toEqual(EMPTY_PHASE_LINES.map((line) => ({ line, ok: false, reason: "phase_empty" })));
  });

  it("a note with no phase key in either block still reads as draft", () => {
    expect(PHASE_MACHINE.start).toBe("draft");
    expect(readCurrentPhase(firstBlockNote("x"))).toEqual({ ok: true, phase: PHASE_MACHINE.start });
    expect(readCurrentPhase(secondBlockNote("x"))).toEqual({ ok: true, phase: PHASE_MACHINE.start });
    // Control: a string phase in the body-top block is still read, so that block is parsed.
    expect(readCurrentPhase(secondBlockNote("x", ['phase: "ready"']))).toEqual({ ok: true, phase: "ready" });
  });
});

describe("phase writes onto a note with an empty stored phase", () => {
  it("both update handlers refuse draft, ready and decomposed with phase_empty, write nothing and never commit", async () => {
    const notesDir = tempDir();
    const records = [];
    for (const [i, line] of EMPTY_PHASE_LINES.entries()) {
      for (const toPhase of ["draft", "ready", "decomposed"]) {
        const id = `empty-${i}-${toPhase}`;
        const file = writeNote(notesDir, id, firstBlockNote(id, [line]));
        const before = fs.readFileSync(file);
        const single = await callHandler("dendron_update_field", { filename: id, field: "phase", value: toPhase }, notesDir);
        const singleCommits = lastHelpers.commitDendronWriteResult.mock.calls.length;
        const multi = await callHandler("dendron_update_fields", { filename: id, fields: { title: "Changed", phase: toPhase } }, notesDir);
        const multiCommits = lastHelpers.commitDendronWriteResult.mock.calls.length;
        records.push({
          line,
          toPhase,
          single: [single.ok, single.error, single.reason, singleCommits],
          multi: [multi.ok, multi.error, multi.reason, multiCommits],
          unchanged: fs.readFileSync(file).equals(before),
        });
      }
    }
    const refused = [false, "phase_write_refused", "phase_empty", 0];
    expect(records).toHaveLength(9);
    expect(records).toEqual(records.map(({ line, toPhase }) => ({ line, toPhase, single: refused, multi: refused, unchanged: true })));
    // Control: an allowed write onto a draft note reaches the commit helper, so the spy is wired.
    const okFile = writeNote(notesDir, "control", firstBlockNote("control", ['phase: "draft"']));
    const allowed = await callHandler("dendron_update_field", { filename: "control", field: "phase", value: "ready" }, notesDir);
    expect(allowed.ok).not.toBe(false);
    expect(lastHelpers.commitDendronWriteResult).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(okFile, "utf8")).toMatch(/phase:\s*"?ready"?/);
  });

  it("the dendron agent and the research agent refuse draft and ready with phase_empty and leave the note byte-identical", async () => {
    const dRoot = dendronAgentRoot();
    const dTool = updateTool(createDendronAgent({ projectId: "test", request: "phase", projectRoot: dRoot }));
    const rRoot = researchAgentRoot();
    const rTool = updateTool(createResearchAgent({ projectId: "test", query: "test", projectRoot: rRoot }));
    const records = [];
    for (const [i, line] of EMPTY_PHASE_LINES.entries()) {
      for (const toPhase of ["draft", "ready"]) {
        const dId = `fieldme-${i}-${toPhase}`;
        const dFile = writeNote(path.join(dRoot, "notes"), dId, firstBlockNote(dId, [line]));
        const dBefore = fs.readFileSync(dFile);
        const d = await dTool.execute({ filename: dId, field: "phase", value: toPhase });
        records.push({ route: "dendron-agent", line, toPhase, got: [d.ok, d.error, d.reason, d.commitOk], unchanged: fs.readFileSync(dFile).equals(dBefore) });

        const rId = `notes.phase-empty-${i}-${toPhase}`;
        const rFile = writeNote(path.join(rRoot, "notes"), rId, firstBlockNote(rId, [line]));
        const rBefore = fs.readFileSync(rFile);
        const r = await rTool.execute({ filename: rId, field: "phase", value: toPhase });
        records.push({ route: "research-agent", line, toPhase, got: [r.ok, r.error, r.reason, r.commitOk], unchanged: fs.readFileSync(rFile).equals(rBefore) });
      }
    }
    const refused = [false, "phase_write_refused", "phase_empty", false];
    expect(records).toHaveLength(12);
    expect(records).toEqual(records.map(({ route, line, toPhase }) => ({ route, line, toPhase, got: refused, unchanged: true })));
    // The dendron agent re-embeds only after a write; a refusal never reaches it.
    expect(vi.mocked(runRagEmbed)).not.toHaveBeenCalled();
  });
});

describe("non-string phase values", () => {
  it("phaseWriteRefusal refuses a non-string phase value with phase_value_not_a_string before reading the note and names its kind", () => {
    const missing = path.join(tempDir(), "does-not-exist.md");
    const cases = [
      [["ready"], "list"],
      [3, "number"],
      [{ name: "ready" }, "object"],
      [true, "boolean"],
      [null, "null"],
      [undefined, "undefined"],
    ];
    const got = cases.map(([value, kind]) => {
      const r = phaseWriteRefusal({ notePath: missing, toPhase: value, tool: "dendron_update_field" });
      return { kind, ok: r && r.ok, error: r && r.error, reason: r && r.reason, namesKind: Boolean(r && String(r.message).includes(kind)) };
    });
    expect(got).toEqual(cases.map(([, kind]) => ({ kind, ok: false, error: "phase_write_refused", reason: "phase_value_not_a_string", namesKind: true })));
    // Control: a string value on the same missing path is read first and refused as note_unreadable,
    // so the non-string refusals above were decided before any read.
    const control = phaseWriteRefusal({ notePath: missing, toPhase: "ready", tool: "dendron_update_field" });
    expect(control.reason).toBe("note_unreadable");
  });

  it("both update handlers refuse an array phase value with phase_value_not_a_string, write nothing and never commit", async () => {
    const notesDir = tempDir();
    const file = writeNote(notesDir, "x", firstBlockNote("x", ['phase: "draft"']));
    const before = fs.readFileSync(file);
    const single = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: ["ready"] }, notesDir);
    expect(lastHelpers.commitDendronWriteResult).not.toHaveBeenCalled();
    const multi = await callHandler("dendron_update_fields", { filename: "x", fields: { title: "Changed", phase: ["ready"] } }, notesDir);
    expect(lastHelpers.commitDendronWriteResult).not.toHaveBeenCalled();
    expect([single.ok, single.error, single.reason]).toEqual([false, "phase_write_refused", "phase_value_not_a_string"]);
    expect([multi.ok, multi.error, multi.reason]).toEqual([false, "phase_write_refused", "phase_value_not_a_string"]);
    expect(single.message).toContain("list");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("the dendron agent refuses an array and the research agent refuses list, number, object, boolean and null phase values, leaving the note byte-identical", async () => {
    const dRoot = dendronAgentRoot();
    const dTool = updateTool(createDendronAgent({ projectId: "test", request: "phase", projectRoot: dRoot }));
    const dFile = writeNote(path.join(dRoot, "notes"), "fieldme", firstBlockNote("fieldme", ['phase: "draft"']));
    const dBefore = fs.readFileSync(dFile);
    const d = await dTool.execute({ filename: "fieldme", field: "phase", value: ["ready"] });
    expect([d.ok, d.error, d.reason, d.commitOk]).toEqual([false, "phase_write_refused", "phase_value_not_a_string", false]);
    expect(fs.readFileSync(dFile).equals(dBefore)).toBe(true);
    expect(vi.mocked(runRagEmbed)).not.toHaveBeenCalled();

    const rRoot = researchAgentRoot();
    const rTool = updateTool(createResearchAgent({ projectId: "test", query: "test", projectRoot: rRoot }));
    const rFile = writeNote(path.join(rRoot, "notes"), "notes.phase-nonstring", firstBlockNote("notes.phase-nonstring", ['phase: "draft"']));
    const rBefore = fs.readFileSync(rFile);
    const values = [
      [["ready"], "list"],
      [3, "number"],
      [{ name: "ready" }, "object"],
      [true, "boolean"],
      [null, "null"],
    ];
    const got = [];
    for (const [value, kind] of values) {
      const r = await rTool.execute({ filename: "notes.phase-nonstring", field: "phase", value });
      got.push({ kind, result: [r.ok, r.error, r.reason, r.commitOk], namesKind: String(r.message).includes(kind) });
    }
    expect(got).toEqual(values.map(([, kind]) => ({ kind, result: [false, "phase_write_refused", "phase_value_not_a_string", false], namesKind: true })));
    expect(fs.readFileSync(rFile).equals(rBefore)).toBe(true);
  });
});

describe("refusals and allowances that existed before", () => {
  it("a stored phase that is a list, a number or an object is still refused with phase_not_a_string, directly and through both update handlers", async () => {
    const stored = {
      list: ["phase:", "  - draft"],
      number: ["phase: 3"],
      object: ["phase:", "  name: draft"],
    };
    const notesDir = tempDir();
    const records = [];
    for (const [kind, lines] of Object.entries(stored)) {
      const direct = readCurrentPhase(firstBlockNote(kind, lines));
      const file = writeNote(notesDir, kind, firstBlockNote(kind, lines));
      const before = fs.readFileSync(file);
      const single = await callHandler("dendron_update_field", { filename: kind, field: "phase", value: "ready" }, notesDir);
      const singleCommits = lastHelpers.commitDendronWriteResult.mock.calls.length;
      const multi = await callHandler("dendron_update_fields", { filename: kind, fields: { title: "Changed", phase: "ready" } }, notesDir);
      const multiCommits = lastHelpers.commitDendronWriteResult.mock.calls.length;
      records.push({
        kind,
        direct: [direct.ok, direct.reason],
        single: [single.ok, single.reason, singleCommits],
        multi: [multi.ok, multi.reason, multiCommits],
        unchanged: fs.readFileSync(file).equals(before),
      });
    }
    expect(records).toEqual(
      Object.keys(stored).map((kind) => ({
        kind,
        direct: [false, "phase_not_a_string"],
        single: [false, "phase_not_a_string", 0],
        multi: [false, "phase_not_a_string", 0],
        unchanged: true,
      })),
    );
  });

  it("a string phase value onto a readable note still follows checkPhaseWrite", async () => {
    const notesDir = tempDir();
    const allowedFile = writeNote(notesDir, "allowed", firstBlockNote("allowed", ['phase: "draft"']));
    const allowed = await callHandler("dendron_update_field", { filename: "allowed", field: "phase", value: "ready" }, notesDir);
    expect(allowed.ok).not.toBe(false);
    expect(fs.readFileSync(allowedFile, "utf8")).toMatch(/phase:\s*"?ready"?/);

    const cases = [
      { id: "unknown", stored: "draft", tool: "dendron_update_field", toPhase: "not-a-real-phase", reason: "unknown_phase" },
      { id: "arch", stored: "draft", tool: "dendron_update_field", toPhase: "arch-approved", reason: "arch_verdict_only" },
      { id: "toolowned", stored: "ready", tool: "dendron_update_fields", toPhase: "planned", reason: "tool_owned_phase" },
      { id: "noedge", stored: "draft", tool: "dendron_update_field", toPhase: "decomposed", reason: "not_in_phase_machine" },
    ];
    const got = [];
    for (const c of cases) {
      const file = writeNote(notesDir, c.id, firstBlockNote(c.id, [`phase: "${c.stored}"`]));
      const before = fs.readFileSync(file);
      const args = c.tool === "dendron_update_fields"
        ? { filename: c.id, fields: { title: "Changed", phase: c.toPhase } }
        : { filename: c.id, field: "phase", value: c.toPhase };
      const out = await callHandler(c.tool, args, notesDir);
      got.push({ id: c.id, ok: out.ok, reason: out.reason, unchanged: fs.readFileSync(file).equals(before) });
    }
    expect(got).toEqual(cases.map((c) => ({ id: c.id, ok: false, reason: c.reason, unchanged: true })));
  });
});
