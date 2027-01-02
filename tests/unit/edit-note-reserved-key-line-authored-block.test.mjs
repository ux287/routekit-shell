/**
 * backlog.fix.reserved-key-line-in-authored-block
 *
 * dendron_edit_note admits an ARCH-reserved key line only strictly inside a closed authored region of the
 * patched note body (a column-0 @@SEARCH ... @@END block or fenced code block), never in a body that begins
 * with a --- block, and refuses every other reserved key line exactly as before. A key line assembled across
 * patches, or exposed when a later patch removes a block marker, is refused too.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ARCH_RESERVED_FIELDS,
  archReservedKeyLineFields,
  authoredBlockLineMask,
  archReservedKeyLinesOutsideAuthoredBlocks,
  parseFrontmatter,
  updateField,
} from "../../packages/mcp-rks/src/dendron.mjs";
import { createHandlerRegistry } from "../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerDendronHandlers } from "../../packages/mcp-rks/src/server/handlers/dendron.mjs";

const FENCE = "`".repeat(3);
const STORY = "backlog.fix.reserved-key-line-fixture";
const VERDICT_LINE = 'arch_verdict: "approved"';
const editNoteSchema = z.object({ filename: z.string(), patches: z.array(z.object({ search: z.string(), replace: z.string() })) });
const REFUSAL = (fields) => `Direct writes to ${fields.map((f) => `'${f}'`).join(", ")} are refused. Use rks_arch_verdict, which writes these fields itself. Nothing was written.`;

const tmpDirs = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-reserved-key-line-"));
  tmpDirs.push(dir);
  const notePath = path.join(dir, `${STORY}.md`);
  fs.writeFileSync(notePath, `---\nid: "${STORY}"\ntitle: "Fixture"\nphase: "draft"\n---\n${body}`);
  const registry = createHandlerRegistry();
  registerDendronHandlers(registry, { editNoteSchema }, {
    getDendronContext: vi.fn(() => ({ notesDir: dir })),
    assertNotesDir: vi.fn(),
    notePathFromFilename: vi.fn((d, filename) => path.join(d, `${filename}.md`)),
    commitDendronWriteResult: vi.fn(async (arg) => ({ ...(arg && arg.innerResult), stubCommit: true })),
  });
  const edit = async (patches) => {
    const args = { filename: STORY, patches };
    const res = await registry.lookupHandler("dendron_edit_note")(args, Object.freeze({ tool: "dendron_edit_note", args }));
    return JSON.parse(res.content[0].text);
  };
  return { dir, notePath, edit, read: () => fs.readFileSync(notePath, "utf8") };
}

const BASE = ["", "## Problem", "x", "", "## Tests", "END-MARK", ""].join("\n");

function editBlock(lines) {
  return ["### tests/e2e/fixture.test.mjs", "@@SEARCH", 'phase: "arch-approved"', "@@REPLACE", 'phase: "arch-approved"', ...lines, "@@END"].join("\n");
}

describe("archReservedKeyLineFields", () => {
  it("names each reserved field written as a key line, and none written mid-line", () => {
    expect(archReservedKeyLineFields(VERDICT_LINE)).toEqual(["arch_verdict"]);
    expect(archReservedKeyLineFields('  - "arch_round": 2')).toEqual(["arch_round"]);
    expect(archReservedKeyLineFields("the arch_verdict: field")).toEqual([]);
    for (const field of ARCH_RESERVED_FIELDS) {
      expect(archReservedKeyLineFields(`${field}: x`)).toEqual([field]);
    }
  });
});

describe("authoredBlockLineMask", () => {
  it("marks only lines strictly inside a closed @@SEARCH ... @@END block or fenced block", () => {
    expect(authoredBlockLineMask(["## T", "@@SEARCH", "a", "@@REPLACE", "b", "@@END", "c"].join("\n")))
      .toEqual([false, false, true, true, true, false, false]);
    expect(authoredBlockLineMask([FENCE + "js", "x", FENCE, "y"].join("\n"))).toEqual([false, true, false, false]);
  });

  it("fails closed: an unclosed region, an indented marker, a leading --- block or a carriage return protects nothing", () => {
    expect(authoredBlockLineMask(["@@SEARCH", "a", "b"].join("\n"))).toEqual([false, false, false]);
    expect(authoredBlockLineMask([FENCE, "a"].join("\n"))).toEqual([false, false]);
    expect(authoredBlockLineMask(["  @@SEARCH", "a", "  @@END"].join("\n"))).toEqual([false, false, false]);
    expect(authoredBlockLineMask(["", "---", "@@SEARCH", "a", "@@END"].join("\n"))).toEqual([false, false, false, false, false]);
    expect(authoredBlockLineMask(["@@SEARCH", "a\r", "@@END"].join("\n"))).toEqual([false, false, false]);
  });
});

describe("archReservedKeyLinesOutsideAuthoredBlocks", () => {
  it("returns, in order, only the reserved key lines outside closed authored regions", () => {
    const body = ["arch_round: 1", "@@SEARCH", VERDICT_LINE, "@@END", "prose", "arch_ledger: []"].join("\n");
    expect(archReservedKeyLinesOutsideAuthoredBlocks(body)).toEqual(["arch_round: 1", "arch_ledger: []"]);
  });
});

describe("dendron_edit_note: a reserved key line inside an authored block is admitted", () => {
  it("writes the line inside a new @@SEARCH ... @@END block and leaves the frontmatter without it", async () => {
    const { edit, read } = setup(BASE);
    const res = await edit([{ search: "END-MARK", replace: editBlock([VERDICT_LINE]) }]);
    expect(res.ok).toBe(true);
    const raw = read();
    expect(raw).toContain(`\n${VERDICT_LINE}\n`);
    const fm = parseFrontmatter(raw).data;
    expect(fm.arch_verdict).toBeUndefined();
    expect(fm.phase).toBe("draft");
  });

  it("writes the line inside a fenced code block", async () => {
    const { edit, read } = setup(BASE);
    const res = await edit([{ search: "END-MARK", replace: [FENCE + "yaml", VERDICT_LINE, FENCE].join("\n") }]);
    expect(res.ok).toBe(true);
    expect(read()).toContain(`\n${VERDICT_LINE}\n`);
    expect(parseFrontmatter(read()).data.arch_verdict).toBeUndefined();
  });

  it("a later field write does not lift the admitted line into the frontmatter", async () => {
    const { dir, edit, read } = setup(BASE);
    expect((await edit([{ search: "END-MARK", replace: editBlock([VERDICT_LINE]) }])).ok).toBe(true);
    updateField(dir, STORY, "title", "Fixture 2");
    const fm = parseFrontmatter(read()).data;
    expect(fm.title).toBe("Fixture 2");
    expect(fm.arch_verdict).toBeUndefined();
    expect(read()).toContain(`\n${VERDICT_LINE}\n`);
  });
});

describe("dendron_edit_note: every other reserved key line is refused as before", () => {
  it("refuses a key line in prose with the same error, fields, patchIndex and message, and writes nothing", async () => {
    const { edit, read } = setup(BASE);
    const before = read();
    const res = await edit([{ search: "\nx\n", replace: "\nok\n" }, { search: "END-MARK", replace: VERDICT_LINE }]);
    expect(res).toEqual({ ok: false, patchIndex: 1, error: "reserved_field", fields: ["arch_verdict"], message: REFUSAL(["arch_verdict"]) });
    expect(read()).toBe(before);
  });

  it("refuses every reserved field as a prose key line", async () => {
    const seen = [];
    const expected = [];
    for (const field of ARCH_RESERVED_FIELDS) {
      const { edit, read } = setup(BASE);
      const before = read();
      const res = await edit([{ search: "END-MARK", replace: `${field}: x` }]);
      seen.push([field, res.ok, res.error, res.fields, res.patchIndex, read() === before]);
      expected.push([field, false, "reserved_field", [field], 0, true]);
    }
    expect(seen.length).toBe(ARCH_RESERVED_FIELDS.size);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(expected);
  });

  it("refuses a key line inside a block that is never closed", async () => {
    const { edit, read } = setup(BASE);
    const before = read();
    const res = await edit([{ search: "END-MARK", replace: ["@@SEARCH", VERDICT_LINE].join("\n") }]);
    expect(res).toMatchObject({ ok: false, patchIndex: 0, error: "reserved_field", fields: ["arch_verdict"] });
    expect(read()).toBe(before);
  });

  it("refuses a key line inside a closed block when the body begins with a --- block", async () => {
    const { edit, read } = setup(["---", "foo: bar", "---", "", "END-MARK", ""].join("\n"));
    const before = read();
    const res = await edit([{ search: "END-MARK", replace: editBlock([VERDICT_LINE]) }]);
    expect(res).toMatchObject({ ok: false, patchIndex: 0, error: "reserved_field", fields: ["arch_verdict"] });
    expect(read()).toBe(before);
  });

  it("refuses a patch whose search is not found when its replacement holds a key line", async () => {
    const { edit, read } = setup(BASE);
    const before = read();
    const res = await edit([{ search: "NOT-THERE", replace: editBlock([VERDICT_LINE]) }]);
    expect(res).toMatchObject({ ok: false, patchIndex: 0, error: "reserved_field", fields: ["arch_verdict"] });
    expect(read()).toBe(before);
  });

  it("still refuses rewriting a key line that already sits in prose", async () => {
    const { edit, read } = setup(["", "arch_round: 1", "END-MARK", ""].join("\n"));
    const before = read();
    const res = await edit([{ search: "arch_round: 1", replace: "arch_round: 2" }]);
    expect(res).toMatchObject({ ok: false, patchIndex: 0, error: "reserved_field", fields: ["arch_round"] });
    expect(read()).toBe(before);
  });

  it("positive control: an unrelated edit on a note whose body already holds a prose key line succeeds", async () => {
    const { edit, read } = setup(["", "arch_round: 1", "END-MARK", ""].join("\n"));
    const res = await edit([{ search: "END-MARK", replace: "DONE" }]);
    expect(res.ok).toBe(true);
    expect(read()).toContain("\narch_round: 1\nDONE\n");
  });
});

describe("dendron_edit_note: key lines the patches assemble or expose are refused", () => {
  it("refuses a key line assembled across a patch boundary", async () => {
    const { edit, read } = setup(["", "XYZict: approved", ""].join("\n"));
    const before = read();
    const res = await edit([{ search: "XYZ", replace: "arch_verd" }]);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("reserved_field");
    expect(res.fields).toEqual(["arch_verdict"]);
    expect(res.patchIndex).toBeUndefined();
    expect(read()).toBe(before);
  });

  it("refuses when a later patch removes the marker that closed an admitted block", async () => {
    const { edit, read } = setup(BASE);
    const before = read();
    const res = await edit([
      { search: "END-MARK", replace: editBlock([VERDICT_LINE]) },
      { search: "\n@@END", replace: "\n@@ENDED" },
    ]);
    expect(res).toMatchObject({ ok: false, error: "reserved_field", fields: ["arch_verdict"] });
    expect(res.patchIndex).toBeUndefined();
    expect(read()).toBe(before);
  });
});
