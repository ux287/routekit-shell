/**
 * backlog.fix.phase-write-follows-phase-machine
 *
 * Phase writes through the caller-facing note paths must follow the phase machine, and a note
 * create may only start at the start phase. Internal writers (updateField called directly) are
 * unchanged.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@routekit/rag/tools");

import { runRagEmbed } from "@routekit/rag/tools";
import { checkPhaseWrite, VALID_PHASES } from "../../packages/mcp-rks/src/workflow/phases.mjs";
import { updateField } from "../../packages/mcp-rks/src/dendron.mjs";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerDendronHandlers } from "../../packages/mcp-rks/src/server/handlers/dendron.mjs";
import { createDendronAgent } from "../../packages/mcp-rks/src/agents/dendron.mjs";
import { createResearchAgent } from "../../packages/mcp-rks/src/agents/research.mjs";
import { executeDendronCreateNoteVerbatim } from "../../packages/mcp-rks/src/server.mjs";

const ENV_KEYS = ["ROUTEKIT_PROJECT_ROOT", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR"];
const HOME_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
const tmpDirs = [];
let savedEnv;
let lastHelpers = null;

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-phase-write-"));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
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

function noteText(id, phase) {
  const lines = ["---", `id: "${id}"`, `title: "Probe"`, `desc: ""`, "updated: 1", "created: 1"];
  if (phase) lines.push(`phase: "${phase}"`);
  lines.push("---", "", "body", "");
  return lines.join("\n");
}

function seed(notesDir, id, phase) {
  fs.mkdirSync(notesDir, { recursive: true });
  const file = path.join(notesDir, `${id}.md`);
  fs.writeFileSync(file, noteText(id, phase), "utf8");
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
  return root;
}

function researchAgentRoot() {
  const root = tempDir();
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".rks", "project.json"),
    JSON.stringify({ projectId: "test-project", branches: { working: "staging", integration: "staging", production: "main" } }),
  );
  return root;
}

function verbatimRoot() {
  const root = tempDir();
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "phase-write-test", root, notesDir: "notes" }), "utf8");
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.DENDRON_VAULT_PATH = path.join(root, "notes");
  return root;
}

// Two namespace schemas: tplbad's template asks for phase arch-approved, tplok's template has no
// phase and adds kind: from-template, so a tplok create proves the template branch ran.
function seedTemplateVault(notesDir) {
  fs.mkdirSync(notesDir, { recursive: true });
  const schema = (id) => ["version: 1", "schemas:", `  - id: ${id}`, `    title: ${id}`, "    parent: root", "    data:", "      namespace: true", `    template: templates.${id}`, ""].join("\n");
  fs.writeFileSync(path.join(notesDir, "schema.tplbad.yml"), schema("tplbad"), "utf8");
  fs.writeFileSync(path.join(notesDir, "schema.tplok.yml"), schema("tplok"), "utf8");
  fs.writeFileSync(path.join(notesDir, "templates.tplbad.md"), ["---", 'id: "templates.tplbad"', 'title: "Bad template"', 'phase: "arch-approved"', "---", "", "template body", ""].join("\n"), "utf8");
  fs.writeFileSync(path.join(notesDir, "templates.tplok.md"), ["---", 'id: "templates.tplok"', 'title: "Ok template"', 'kind: "from-template"', "---", "", "template body", ""].join("\n"), "utf8");
}

describe("checkPhaseWrite", () => {
  it("draft to decomposed is refused; ready and arch-approved to decomposed are allowed", () => {
    expect(checkPhaseWrite("draft", "decomposed").allowed).toBe(false);
    expect(checkPhaseWrite("ready", "decomposed").allowed).toBe(true);
    expect(checkPhaseWrite("arch-approved", "decomposed").allowed).toBe(true);
  });

  it("draft to ready is allowed; draft to planned is refused", () => {
    expect(checkPhaseWrite("draft", "ready").allowed).toBe(true);
    expect(checkPhaseWrite("draft", "planned").allowed).toBe(false);
  });

  it("every phase to arch-approved is refused, arch-approved itself included", () => {
    expect(VALID_PHASES).toContain("arch-approved");
    expect(VALID_PHASES).toContain("ready");
    const allowedFrom = VALID_PHASES.filter((from) => checkPhaseWrite(from, "arch-approved").allowed !== false);
    expect(allowedFrom).toEqual([]);
  });

  it("planned to arch-approved is refused; executed to ready is allowed", () => {
    expect(checkPhaseWrite("planned", "arch-approved").allowed).toBe(false);
    expect(checkPhaseWrite("executed", "ready").allowed).toBe(true);
  });

  it("a same-phase write is allowed for a caller-writable phase and refused for a tool-owned one", () => {
    expect(checkPhaseWrite("ready", "ready").allowed).toBe(true);
    expect(checkPhaseWrite("draft", "draft").allowed).toBe(true);
    expect(checkPhaseWrite("planned", "planned").allowed).toBe(false);
  });

  it("a tool-owned phase is refused even on a phase machine edge", () => {
    expect(checkPhaseWrite("ready", "planned").allowed).toBe(false);
    expect(checkPhaseWrite("arch-approved", "executing").allowed).toBe(false);
    expect(checkPhaseWrite("executed", "integrated").allowed).toBe(false);
    expect(checkPhaseWrite("integrated", "released").allowed).toBe(false);
  });

  it("an unknown phase name is refused with Invalid phase", () => {
    const r = checkPhaseWrite("draft", "not-a-real-phase");
    expect(r.allowed).toBe(false);
    expect(r.message).toMatch(/Invalid phase/);
  });
});

describe("dendron_update_field handler phase writes", () => {
  it("draft to decomposed returns ok false, leaves the file byte-identical and names draft, decomposed and ready", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const before = fs.readFileSync(file);
    const out = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "decomposed" }, notesDir);
    expect(out.ok).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    const text = JSON.stringify(out);
    expect(text).toContain("draft");
    expect(text).toContain("decomposed");
    expect(text).toContain("ready");
  });

  it("adversarial, arch-approved onto a draft note is refused, structured, byte-identical, naming rks_arch_verdict", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const before = fs.readFileSync(file);
    const out = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "arch-approved" }, notesDir);
    expect(out.thrown).toBeUndefined();
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("rks_arch_verdict");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("ready to planned is refused and leaves the file byte-identical", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "ready");
    const before = fs.readFileSync(file);
    const out = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "planned" }, notesDir);
    expect(out.ok).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("a note whose stored phase is a list is refused and left byte-identical", async () => {
    const notesDir = tempDir();
    fs.mkdirSync(notesDir, { recursive: true });
    const file = path.join(notesDir, "listy.md");
    fs.writeFileSync(file, ["---", 'id: "listy"', 'title: "Probe"', "updated: 1", "created: 1", "phase:", "  - draft", "---", "", "body", ""].join("\n"), "utf8");
    const before = fs.readFileSync(file);
    const out = await callHandler("dendron_update_field", { filename: "listy", field: "phase", value: "ready" }, notesDir);
    expect(out.ok).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("an array value for phase is refused and the file left byte-identical", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const before = fs.readFileSync(file);
    const out = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: ["arch-approved"] }, notesDir);
    expect(out.ok).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("ready to arch-approved returns ok false and names rks_arch_verdict", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "ready");
    const before = fs.readFileSync(file);
    const out = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "arch-approved" }, notesDir);
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("rks_arch_verdict");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("draft to ready still succeeds", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const out = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "ready" }, notesDir);
    expect(out.ok).not.toBe(false);
    expect(fs.readFileSync(file, "utf8")).toMatch(/phase:\s*"?ready"?/);
  });

  it("an unknown phase name is still refused with Invalid phase", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const before = fs.readFileSync(file);
    const out = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "not-a-real-phase" }, notesDir);
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toMatch(/Invalid phase/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("a note with no phase is treated as draft", async () => {
    const notesDir = tempDir();
    const skip = seed(notesDir, "skip", undefined);
    const before = fs.readFileSync(skip);
    const refused = await callHandler("dendron_update_field", { filename: "skip", field: "phase", value: "planned" }, notesDir);
    expect(refused.ok).toBe(false);
    expect(fs.readFileSync(skip).equals(before)).toBe(true);

    const okFile = seed(notesDir, "fine", undefined);
    const allowed = await callHandler("dendron_update_field", { filename: "fine", field: "phase", value: "ready" }, notesDir);
    expect(allowed.ok).not.toBe(false);
    expect(fs.readFileSync(okFile, "utf8")).toMatch(/phase:\s*"?ready"?/);
  });
});

describe("dendron_update_fields handler phase writes", () => {
  it("adversarial, arch-approved onto a draft note refuses the whole call and writes neither field, naming rks_arch_verdict", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const before = fs.readFileSync(file);
    const out = await callHandler(
      "dendron_update_fields",
      { filename: "x", fields: { title: "Changed", phase: "arch-approved" } },
      notesDir,
    );
    expect(out.thrown).toBeUndefined();
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("rks_arch_verdict");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("a refused phase entry refuses the whole call and writes nothing", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const before = fs.readFileSync(file);
    const out = await callHandler(
      "dendron_update_fields",
      { filename: "x", fields: { title: "Changed", phase: "decomposed" } },
      notesDir,
    );
    expect(out.ok).toBe(false);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("a refused phase write on either update handler never reaches commitDendronWriteResult", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    const before = fs.readFileSync(file);
    const single = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "planned" }, notesDir);
    expect(single.ok).toBe(false);
    expect(lastHelpers.commitDendronWriteResult).not.toHaveBeenCalled();
    const multi = await callHandler("dendron_update_fields", { filename: "x", fields: { title: "Changed", phase: "planned" } }, notesDir);
    expect(multi.ok).toBe(false);
    expect(lastHelpers.commitDendronWriteResult).not.toHaveBeenCalled();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    // Control: an allowed phase write does reach the commit helper, so the spy is wired.
    const allowed = await callHandler("dendron_update_field", { filename: "x", field: "phase", value: "ready" }, notesDir);
    expect(allowed.ok).not.toBe(false);
    expect(lastHelpers.commitDendronWriteResult).toHaveBeenCalledTimes(1);
  });
});

describe("note creates start at the start phase", () => {
  it("adversarial, dendron_create_note handler refuses content frontmatter phase arch-approved and writes no file", async () => {
    const notesDir = tempDir();
    fs.mkdirSync(notesDir, { recursive: true });
    const out = await callHandler(
      "dendron_create_note",
      { filename: "backlog.fix.probe-create", title: "Probe", content: "---\nphase: \"arch-approved\"\n---\n\nbody\n" },
      notesDir,
    );
    expect(out.thrown).toBeUndefined();
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("arch-approved");
    expect(fs.existsSync(path.join(notesDir, "backlog.fix.probe-create.md"))).toBe(false);
  });

  it("dendron_create_note handler still creates a note whose content frontmatter says phase draft", async () => {
    const notesDir = tempDir();
    fs.mkdirSync(notesDir, { recursive: true });
    const out = await callHandler(
      "dendron_create_note",
      { filename: "backlog.fix.probe-draft", title: "Probe", content: "---\nphase: \"draft\"\n---\n\nbody\n" },
      notesDir,
    );
    expect(out.ok).not.toBe(false);
    expect(fs.readFileSync(path.join(notesDir, "backlog.fix.probe-draft.md"), "utf8")).toMatch(/phase:\s*"?draft"?/);
  });

  it("adversarial, the token-less create route refuses phase arch-approved and still writes a plain create", async () => {
    const root = tempDir();
    fs.mkdirSync(path.join(root, "notes"), { recursive: true });
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "phase-write-test", root, notesDir: "notes" }), "utf8");
    process.env.ROUTEKIT_PROJECT_ROOT = root;
    process.env.DENDRON_VAULT_PATH = path.join(root, "notes");

    const control = await executeDendronCreateNoteVerbatim({ filename: "backlog.fix.probe-verbatim-control", title: "Probe", content: "body" });
    expect(control.ok).not.toBe(false);
    expect(fs.existsSync(path.join(root, "notes", "backlog.fix.probe-verbatim-control.md"))).toBe(true);

    const out = await executeDendronCreateNoteVerbatim({
      filename: "backlog.fix.probe-verbatim",
      title: "Probe",
      content: "---\nphase: \"arch-approved\"\n---\n\nbody\n",
    });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("arch-approved");
    expect(fs.existsSync(path.join(root, "notes", "backlog.fix.probe-verbatim.md"))).toBe(false);
  });

  it("a schema template whose phase is not draft is refused on the dendron_create_note handler and writes nothing", async () => {
    const notesDir = tempDir();
    seedTemplateVault(notesDir);
    const control = await callHandler("dendron_create_note", { filename: "tplok.control", title: "Control" }, notesDir);
    expect(control.ok).not.toBe(false);
    expect(fs.readFileSync(path.join(notesDir, "tplok.control.md"), "utf8")).toMatch(/kind:\s*"?from-template"?/);
    const out = await callHandler("dendron_create_note", { filename: "tplbad.probe", title: "Probe" }, notesDir);
    expect(out.thrown).toBeUndefined();
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("arch-approved");
    expect(fs.existsSync(path.join(notesDir, "tplbad.probe.md"))).toBe(false);
  });

  it("a schema template whose phase is not draft is refused on the token-less create route and writes nothing", async () => {
    const root = verbatimRoot();
    const notesDir = path.join(root, "notes");
    seedTemplateVault(notesDir);
    const control = await executeDendronCreateNoteVerbatim({ filename: "tplok.control", title: "Control" });
    expect(control.ok).not.toBe(false);
    expect(fs.readFileSync(path.join(notesDir, "tplok.control.md"), "utf8")).toMatch(/kind:\s*"?from-template"?/);
    const out = await executeDendronCreateNoteVerbatim({ filename: "tplbad.probe", title: "Probe" });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("arch-approved");
    expect(fs.existsSync(path.join(notesDir, "tplbad.probe.md"))).toBe(false);
  });

  it("a schema template whose phase is not draft is refused on the dendron agent create and writes nothing", async () => {
    const root = dendronAgentRoot();
    const notesDir = path.join(root, "notes");
    seedTemplateVault(notesDir);
    const agent = createDendronAgent({ projectId: "test", request: "create", projectRoot: root });
    const tool = agent.tools.find((t) => t.name === "dendron_create");
    const control = await tool.execute({ filename: "tplok.control", title: "Control" });
    expect(control.ok).not.toBe(false);
    expect(fs.readFileSync(path.join(notesDir, "tplok.control.md"), "utf8")).toMatch(/kind:\s*"?from-template"?/);
    const out = await tool.execute({ filename: "tplbad.probe", title: "Probe" });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("arch-approved");
    expect(fs.existsSync(path.join(notesDir, "tplbad.probe.md"))).toBe(false);
  });

  it("dendron_edit_note cannot change the frontmatter phase through a patch", async () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "draft");
    await callHandler("dendron_edit_note", { filename: "x", patches: [{ search: "body", replace: "phase: \"arch-approved\"\nbody" }] }, notesDir);
    const fm = fs.readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(fm).not.toBeNull();
    expect(fm[1]).toMatch(/^phase:\s*"?draft"?\s*$/m);
    expect(fm[1]).not.toMatch(/arch-approved/);
  });
});

describe("agent update paths", () => {
  it("adversarial, dendron agent refuses arch-approved onto a draft note and leaves the file unchanged", async () => {
    const root = dendronAgentRoot();
    const file = seed(path.join(root, "notes"), "fieldme", "draft");
    const before = fs.readFileSync(file);
    const agent = createDendronAgent({ projectId: "test", request: "phase", projectRoot: root });
    const tool = agent.tools.find((t) => t.name === "dendron_update_field");
    const out = await tool.execute({ filename: "fieldme", field: "phase", value: "arch-approved" });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("rks_arch_verdict");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("adversarial, research agent refuses arch-approved onto a draft notes.* note and leaves the file unchanged", async () => {
    const root = researchAgentRoot();
    const file = seed(path.join(root, "notes"), "notes.phase-probe", "draft");
    const before = fs.readFileSync(file);
    const agent = createResearchAgent({ projectId: "test", query: "test", projectRoot: root });
    const tool = agent.tools.find((t) => t.name === "dendron_update_field");
    const out = await tool.execute({ filename: "notes.phase-probe", field: "phase", value: "arch-approved" });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("rks_arch_verdict");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("dendron agent refuses draft to decomposed and leaves the file unchanged", async () => {
    const root = tempDir();
    fs.mkdirSync(path.join(root, ".rks", "prompts"), { recursive: true });
    const file = seed(path.join(root, "notes"), "fieldme", "draft");
    const before = fs.readFileSync(file);
    const agent = createDendronAgent({ projectId: "test", request: "phase", projectRoot: root });
    const tool = agent.tools.find((t) => t.name === "dendron_update_field");
    const out = await tool.execute({ filename: "fieldme", field: "phase", value: "decomposed" });
    expect(out.ok).not.toBe(true);
    expect(JSON.stringify(out)).toContain("decomposed");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("research agent refuses draft to decomposed and leaves the file unchanged", async () => {
    const root = tempDir();
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".rks", "project.json"),
      JSON.stringify({ projectId: "test-project", branches: { working: "staging", integration: "staging", production: "main" } }),
    );
    const file = seed(path.join(root, "notes"), "notes.phase-probe", "draft");
    const before = fs.readFileSync(file);
    const agent = createResearchAgent({ projectId: "test", query: "test", projectRoot: root });
    const tool = agent.tools.find((t) => t.name === "dendron_update_field");
    const out = await tool.execute({ filename: "notes.phase-probe", field: "phase", value: "decomposed" });
    expect(out.ok).not.toBe(true);
    expect(JSON.stringify(out)).toContain("decomposed");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});

describe("internal writers", () => {
  it("updateField called directly still writes arch-approved from planned", () => {
    const notesDir = tempDir();
    const file = seed(notesDir, "x", "planned");
    expect(() => updateField(notesDir, "x", "phase", "arch-approved", { skipEmbed: true })).not.toThrow();
    expect(fs.readFileSync(file, "utf8")).toMatch(/phase:\s*"?arch-approved"?/);
  });
});
