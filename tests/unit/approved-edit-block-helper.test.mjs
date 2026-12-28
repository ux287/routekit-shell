/**
 * backlog.fix.offrail-fixture-approved-block-helper, AC1-AC3: the shared fixture helper builds blocks that
 * the ship's own parsers read back as exactly the bytes a fixture writes, and refuses any block that would
 * not.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { extractExplicitEdits } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import { extractCreateFileBlocks } from "../../packages/mcp-rks/src/server/planner-utils.mjs";
import {
  approvedEditBlocks,
  approvedCreateBlocks,
  applyApprovedEdits,
  normalizeApproved,
} from "../helpers/approved-edit-block.mjs";

const MARK = "@@";
const FENCE = "`".repeat(3);
const DIRECTIVE = ["//", "CREATE", "FILE:"].join(" ");

describe("approvedEditBlocks", () => {
  it("AC1 builds one non-identity block per target that reproduces the written bytes", () => {
    const targets = [
      { path: "packages/app/src/example.mjs", base: "export const v = 1;\n", written: "export const v = 2;\n" },
      { path: ".cursor/hooks.json", base: "{\n  \"a\": 1\n}\n", written: "{\n  \"a\": 2\n}\n" },
    ];
    const text = approvedEditBlocks(targets);
    const edits = extractExplicitEdits(text, null, targets.map((t) => t.path));
    const rows = targets.map((t) => {
      const own = edits.filter((e) => e.file === t.path);
      return {
        path: t.path,
        count: own.length,
        identity: own.some((e) => e.search === e.replace),
        applied: own.length === 1 ? normalizeApproved(applyApprovedEdits(t.base, own)) : null,
      };
    });
    expect(edits).toHaveLength(2);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(targets.map((t) => ({ path: t.path, count: 1, identity: false, applied: normalizeApproved(t.written) })));
  });

  it("AC1 applies a REPLACE carrying $& and $1 literally", () => {
    const written = "const s = \"$& and $1\";\n";
    const text = approvedEditBlocks([{ path: "a/x.mjs", base: "const s = 1;\n", written }]);
    const edits = extractExplicitEdits(text, null, ["a/x.mjs"]);
    expect(applyApprovedEdits("const s = 1;\n", edits)).toBe(written);
  });

  it("AC1 reads CRLF as LF and ignores trailing newlines", () => {
    const text = approvedEditBlocks([{ path: "a/x.mjs", base: "one\r\ntwo\r\n", written: "one\r\nthree\r\n\n" }]);
    const edits = extractExplicitEdits(text, null, ["a/x.mjs"]);
    expect(normalizeApproved(applyApprovedEdits("one\r\ntwo\r\n", edits))).toBe("one\nthree");
  });

  it("AC2 writes no marker line but its own and no code fence", () => {
    const text = approvedEditBlocks([{ path: "allowed.txt", base: "base\n", written: "edit\n" }]);
    expect(text.split("\n").filter((l) => l.startsWith(MARK))).toEqual([`${MARK}SEARCH`, `${MARK}REPLACE`, `${MARK}END`]);
    expect(text).not.toContain(FENCE);
  });

  it.each([
    ["an empty base", { path: "a/x.mjs", base: "", written: "x\n" }, /base is empty/],
    ["an identity change", { path: "a/x.mjs", base: "x\n", written: "x\n\n" }, /identity/],
    ["a marker line in the written bytes", { path: "a/x.mjs", base: "x\n", written: `${MARK}END\n` }, /starting with/],
    ["a code-fence line in the base", { path: "a/x.mjs", base: `${FENCE}js\nx\n`, written: "y\n" }, /code-fence/],
    ["a path containing whitespace", { path: "a/x y.mjs", base: "x\n", written: "y\n" }, /whitespace/],
  ])("AC2 refuses %s", (_label, target, message) => {
    expect(() => approvedEditBlocks([target])).toThrow(message);
  });

  it("AC2 refuses a duplicated path and an empty list", () => {
    const t = { path: "a/x.mjs", base: "x\n", written: "y\n" };
    expect(() => approvedEditBlocks([t, t])).toThrow(/listed twice/);
    expect(() => approvedEditBlocks([])).toThrow(/non-empty/);
  });

  it("AC2 the helper source writes no marker line, no code-fence line and no create directive literally", () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "helpers", "approved-edit-block.mjs"), "utf8");
    const offending = src.split("\n").filter((l) => l.trimStart().startsWith(MARK) || l.trimStart().startsWith(FENCE));
    expect(offending).toEqual([]);
    expect(src).not.toContain(DIRECTIVE);
    expect(src).not.toContain(FENCE);
  });
});

describe("applyApprovedEdits", () => {
  it("refuses a SEARCH that is absent, or that occurs more than once", () => {
    expect(() => applyApprovedEdits("a\n", [{ search: "b", replace: "c" }])).toThrow(/does not occur/);
    expect(() => applyApprovedEdits("a\na\n", [{ search: "a", replace: "c" }])).toThrow(/more than once/);
  });
});

describe("approvedCreateBlocks", () => {
  it("AC3 builds an exact create block that the ship's create parser reads back", () => {
    const written = "export const b = 1;\nexport const c = 2;\n";
    const text = approvedCreateBlocks([{ path: "packages/app/src/b.mjs", written }]);
    expect(text.split("\n")).toContain(`${DIRECTIVE} packages/app/src/b.mjs`);
    const blocks = extractCreateFileBlocks(text, { declaredCreatePaths: ["packages/app/src/b.mjs"] });
    expect(normalizeApproved(blocks.get("packages/app/src/b.mjs"))).toBe(normalizeApproved(written));
  });

  it("AC3 refuses empty content and a code-fence line", () => {
    expect(() => approvedCreateBlocks([{ path: "a/b.mjs", written: "\n" }])).toThrow(/needs content/);
    expect(() => approvedCreateBlocks([{ path: "a/b.mjs", written: `x\n${FENCE}\n` }])).toThrow(/code-fence/);
  });
});
