/**
 * backlog.fix.dendron-body-writes-refuse-arch-reserved-key-lines
 *
 * The dendron_create_note handler and the dendron agent's dendron_create and dendron_edit refuse an
 * ARCH-reserved key line in the note body unless it sits strictly inside a closed authored block
 * (archReservedKeyLinesOutsideAuthoredBlocks, from backlog.fix.reserved-key-line-in-authored-block).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runRagEmbed } from "@routekit/rag/tools";
import { ARCH_RESERVED_FIELDS, parseFrontmatter } from "../../packages/mcp-rks/src/dendron.mjs";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerDendronHandlers } from "../../packages/mcp-rks/src/server/handlers/dendron.mjs";
import { createDendronAgent } from "../../packages/mcp-rks/src/agents/dendron.mjs";

vi.mock("@routekit/rag/tools");

const FENCE = "`".repeat(3);
const VERDICT_LINE = 'arch_verdict: "approved"';
const keyLine = (field) => `${field}: x`;
const editBlock = (line) => ["### tests/e2e/fixture.test.mjs", "@@SEARCH", "x", "@@REPLACE", line, "@@END"].join("\n");
const createNoteSchema = z.object({
  filename: z.string(),
  title: z.string().optional(),
  desc: z.string().optional(),
  content: z.string().optional(),
  testFile: z.string().optional(),
});
const GUARDS = [["no writeGuard", undefined], ["a writeGuard that returns null", () => null]];

const tmpDirs = [];
beforeEach(() => {
  vi.mocked(runRagEmbed).mockResolvedValue({ ok: true, indexed: 1 });
});
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function handlerSetup() {
  const dir = tmp("rks-body-reserved-h-");
  const registry = createHandlerRegistry();
  registerDendronHandlers(registry, { createNoteSchema }, {
    getDendronContext: vi.fn(() => ({ notesDir: dir })),
    assertNotesDir: vi.fn(),
    notePathFromFilename: vi.fn((d, filename) => path.join(d, `${filename}.md`)),
    commitDendronWriteResult: vi.fn(async (arg) => ({ ...(arg && arg.innerResult), stubCommit: true })),
  });
  const create = async (filename, content) => {
    const args = { filename, title: "Fixture", content };
    const res = await registry.lookupHandler("dendron_create_note")(args, Object.freeze({ tool: "dendron_create_note", args }));
    return JSON.parse(res.content[0].text);
  };
  const notePath = (filename) => path.join(dir, `${filename}.md`);
  return { create, notePath };
}

function agentSetup(writeGuard) {
  const root = tmp("rks-body-reserved-a-");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.mkdirSync(path.join(root, ".rks", "prompts"), { recursive: true });
  const agent = createDendronAgent({ projectId: "test", request: "write", projectRoot: root, writeGuard });
  const tool = (name) => agent.tools.find((t) => t.name === name);
  const notePath = (filename) => path.join(root, "notes", `${filename}.md`);
  const seed = (filename, body) => {
    fs.writeFileSync(notePath(filename), `---\nid: "${filename}"\ntitle: "t"\n---\n${body}`);
    return fs.readFileSync(notePath(filename), "utf8");
  };
  return { tool, notePath, seed };
}

describe("dendron_create_note handler: reserved key lines outside authored blocks are refused", () => {
  it("refuses a key line in a second --- block at the top of the body, and writes nothing", async () => {
    const { create, notePath } = handlerSetup();
    const content = ["---", "title: Fixture", "---", "---", VERDICT_LINE, "---", "", "body"].join("\n");
    await expect(create("scratch.second-block", content)).rejects.toThrow(/arch_verdict/);
    expect(fs.existsSync(notePath("scratch.second-block"))).toBe(false);
  });

  it("refuses a key line in prose when content has no frontmatter, and writes nothing", async () => {
    const { create, notePath } = handlerSetup();
    const content = ["## Notes", "", keyLine("arch_ledger"), "", "more"].join("\n");
    await expect(create("scratch.prose", content)).rejects.toThrow(/arch_ledger/);
    expect(fs.existsSync(notePath("scratch.prose"))).toBe(false);
  });

  it("refuses a key line inside a block that is never closed, and writes nothing", async () => {
    const { create, notePath } = handlerSetup();
    const content = ["## Tests", "@@SEARCH", VERDICT_LINE].join("\n");
    await expect(create("scratch.unclosed", content)).rejects.toThrow(/arch_verdict/);
    expect(fs.existsSync(notePath("scratch.unclosed"))).toBe(false);
  });

  it("refuses every reserved field as a prose key line", async () => {
    const seen = [];
    const expected = [];
    for (const field of ARCH_RESERVED_FIELDS) {
      const { create, notePath } = handlerSetup();
      let message = null;
      try {
        await create("scratch.every", ["## N", keyLine(field)].join("\n"));
      } catch (err) {
        message = String(err?.message ?? err);
      }
      seen.push([field, message !== null && message.includes(field), fs.existsSync(notePath("scratch.every"))]);
      expected.push([field, true, false]);
    }
    expect(seen.length).toBe(ARCH_RESERVED_FIELDS.size);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(expected);
  });

  it("keeps the existing leading-block refusal text", async () => {
    const { create, notePath } = handlerSetup();
    const content = ["---", keyLine("arch_round"), "---", "body"].join("\n");
    await expect(create("scratch.leading", content)).rejects.toThrow(/content frontmatter carries ARCH-reserved field\(s\) arch_round/);
    expect(fs.existsSync(notePath("scratch.leading"))).toBe(false);
  });
});

describe("dendron_create_note handler: authored blocks and mid-line mentions are admitted", () => {
  it("creates a note whose closed @@SEARCH ... @@END block holds the line, and keeps it out of the frontmatter", async () => {
    const { create, notePath } = handlerSetup();
    const res = await create("scratch.block", ["## Tests", "", editBlock(VERDICT_LINE), ""].join("\n"));
    expect(res.ok).toBe(true);
    const raw = fs.readFileSync(notePath("scratch.block"), "utf8");
    expect(raw).toContain(`\n${VERDICT_LINE}\n`);
    expect(parseFrontmatter(raw).data.arch_verdict).toBeUndefined();
  });

  it("creates a note whose closed fenced block holds the line", async () => {
    const { create, notePath } = handlerSetup();
    const res = await create("scratch.fenced", ["## Tests", FENCE + "yaml", VERDICT_LINE, FENCE, ""].join("\n"));
    expect(res.ok).toBe(true);
    const raw = fs.readFileSync(notePath("scratch.fenced"), "utf8");
    expect(raw).toContain(`\n${VERDICT_LINE}\n`);
    expect(parseFrontmatter(raw).data.arch_verdict).toBeUndefined();
  });

  it("creates a note whose prose names reserved fields only mid-line, with the body as given", async () => {
    const { create, notePath } = handlerSetup();
    const body = "The arch_verdict: field and arch_round: are written by rks_arch_verdict only.\n";
    const res = await create("scratch.midline", body);
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(notePath("scratch.midline"), "utf8")).toContain(body);
  });
});

describe("dendron agent: dendron_create and dendron_edit", () => {
  for (const [label, guard] of GUARDS) {
    it(`dendron_create refuses a prose key line with ${label}, and writes nothing`, async () => {
      const { tool, notePath } = agentSetup(guard);
      const res = await tool("dendron_create").execute({ filename: "notes.fixture", title: "t", content: ["## N", keyLine("arch_guard_review")].join("\n") });
      expect(res).toMatchObject({ ok: false, error: "reserved_field", fields: ["arch_guard_review"] });
      expect(fs.existsSync(notePath("notes.fixture"))).toBe(false);
    });

    it(`dendron_edit refuses a prose key line with ${label}, and leaves the note's bytes unchanged`, async () => {
      const { tool, notePath, seed } = agentSetup(guard);
      const before = seed("notes.fixture", "\nbody\n");
      const res = await tool("dendron_edit").execute({ filename: "notes.fixture", content: ["## N", keyLine("arch_subject")].join("\n") });
      expect(res).toMatchObject({ ok: false, error: "reserved_field", fields: ["arch_subject"] });
      expect(fs.readFileSync(notePath("notes.fixture"), "utf8")).toBe(before);
    });
  }

  it("both tools refuse every reserved field as a prose key line", async () => {
    const seen = [];
    const expected = [];
    for (const field of ARCH_RESERVED_FIELDS) {
      const { tool, notePath, seed } = agentSetup(undefined);
      const content = ["## N", keyLine(field)].join("\n");
      const created = await tool("dendron_create").execute({ filename: "notes.every", title: "t", content });
      seen.push(["create", field, created.ok, created.error, created.fields, fs.existsSync(notePath("notes.every"))]);
      expected.push(["create", field, false, "reserved_field", [field], false]);
      const before = seed("notes.edited", "\nbody\n");
      const edited = await tool("dendron_edit").execute({ filename: "notes.edited", content });
      seen.push(["edit", field, edited.ok, edited.error, edited.fields, fs.readFileSync(notePath("notes.edited"), "utf8") === before]);
      expected.push(["edit", field, false, "reserved_field", [field], true]);
    }
    expect(seen.length).toBe(2 * ARCH_RESERVED_FIELDS.size);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(expected);
  });

  it("both tools write the line inside a closed @@SEARCH ... @@END block, and keep it out of the frontmatter", async () => {
    const { tool, notePath, seed } = agentSetup(undefined);
    const content = ["## Tests", "", editBlock(VERDICT_LINE), ""].join("\n");
    const created = await tool("dendron_create").execute({ filename: "notes.block", title: "t", content });
    expect(created.ok).toBe(true);
    const createdRaw = fs.readFileSync(notePath("notes.block"), "utf8");
    expect(createdRaw).toContain(`\n${VERDICT_LINE}\n`);
    expect(parseFrontmatter(createdRaw).data.arch_verdict).toBeUndefined();
    seed("notes.edited", "\nbody\n");
    const edited = await tool("dendron_edit").execute({ filename: "notes.edited", content });
    expect(edited.ok).toBe(true);
    const editedRaw = fs.readFileSync(notePath("notes.edited"), "utf8");
    expect(editedRaw).toContain(`\n${VERDICT_LINE}\n`);
    expect(parseFrontmatter(editedRaw).data.arch_verdict).toBeUndefined();
  });

  it("both tools refuse that block when the content begins with a --- block", async () => {
    const { tool, notePath, seed } = agentSetup(undefined);
    const content = ["---", "foo: bar", "---", editBlock(VERDICT_LINE)].join("\n");
    const created = await tool("dendron_create").execute({ filename: "notes.leading", title: "t", content });
    expect(created).toMatchObject({ ok: false, error: "reserved_field", fields: ["arch_verdict"] });
    expect(fs.existsSync(notePath("notes.leading"))).toBe(false);
    const before = seed("notes.edited", "\nbody\n");
    const edited = await tool("dendron_edit").execute({ filename: "notes.edited", content });
    expect(edited).toMatchObject({ ok: false, error: "reserved_field", fields: ["arch_verdict"] });
    expect(fs.readFileSync(notePath("notes.edited"), "utf8")).toBe(before);
  });

  it("positive control: both tools behave as today for content with no reserved key line", async () => {
    const { tool, notePath, seed } = agentSetup(undefined);
    const created = await tool("dendron_create").execute({ filename: "notes.plain", title: "t", content: "## Plain\n\nhello\n" });
    expect(created.ok).toBe(true);
    expect(fs.readFileSync(notePath("notes.plain"), "utf8")).toContain("hello");
    seed("notes.edited", "\nbody\n");
    const edited = await tool("dendron_edit").execute({ filename: "notes.edited", content: "## Replaced\n" });
    expect(edited.ok).toBe(true);
    const raw = fs.readFileSync(notePath("notes.edited"), "utf8");
    expect(raw).toContain("## Replaced");
    expect(raw).not.toContain("\nbody\n");
  });
});
