// backlog.fix.gray-matter-cache-masks-failed-parse
// gray-matter caches the file object before parsing it when it is called with no options, so a
// failed parse made every later parse of the same bytes return data {} without throwing.
// Each case uses its own bytes, so no case depends on cache state left by another.
import { describe, it, expect } from "vitest";
import matter from "gray-matter";
import {
  parseFrontmatter,
  checkNoteFenceIntegrity,
} from "../../packages/mcp-rks/src/shared/frontmatter.mjs";

const note = (frontmatter, body = "body\n") => `---\n${frontmatter}\n---\n${body}`;

describe("shared frontmatter parse cache bypass", () => {
  it("parseFrontmatter throws on every call for the same malformed bytes", () => {
    const raw = note("title: [unclosed-repeat");
    expect(() => parseFrontmatter(raw)).toThrow();
    expect(() => parseFrontmatter(raw)).toThrow();
    expect(() => parseFrontmatter(raw)).toThrow();
  });

  it("parseFrontmatter throws on malformed bytes that gray-matter already cached", () => {
    const raw = note("title: [unclosed-primed");
    expect(() => matter(raw)).toThrow();
    // Control: the cache really is poisoned for these bytes.
    expect(matter(raw).data).toEqual({});
    expect(() => parseFrontmatter(raw)).toThrow();
  });

  it("checkNoteFenceIntegrity returns frontmatter_unparseable on every call for the same block", () => {
    const frontmatter = "title: [unclosed-fence";
    const raw = note(frontmatter);
    const refused = { ok: false, reason: "frontmatter_unparseable" };
    expect(checkNoteFenceIntegrity(raw, frontmatter)).toEqual(refused);
    expect(checkNoteFenceIntegrity(raw, frontmatter)).toEqual(refused);
    expect(checkNoteFenceIntegrity(raw, frontmatter)).toEqual(refused);
  });

  it("a well-formed note parses to the same data and content on every call", () => {
    const frontmatter = "id: cache-ok\nphase: ready\ntestFiles:\n  - tests/unit/a.test.mjs";
    const raw = note(frontmatter, "\n## Problem\n\ntext\n");
    const data = { id: "cache-ok", phase: "ready", testFiles: ["tests/unit/a.test.mjs"] };
    const content = "\n## Problem\n\ntext\n";

    const first = parseFrontmatter(raw);
    expect(first.data).toEqual(data);
    expect(first.content).toBe(content);
    expect(checkNoteFenceIntegrity(raw, frontmatter)).toEqual({ ok: true });

    const second = parseFrontmatter(raw);
    expect(second.data).toEqual(data);
    expect(second.content).toBe(content);
    expect(checkNoteFenceIntegrity(raw, frontmatter)).toEqual({ ok: true });
  });

  it("empty, null and body-only content still parse to empty data", () => {
    const empty = parseFrontmatter("");
    expect(empty.data).toEqual({});
    expect(empty.content).toBe("");

    const fromNull = parseFrontmatter(null);
    expect(fromNull.data).toEqual({});
    expect(fromNull.content).toBe("");

    const bodyOnly = parseFrontmatter("just a body\n");
    expect(bodyOnly.data).toEqual({});
    expect(bodyOnly.content).toBe("just a body\n");
  });
});
