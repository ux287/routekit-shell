// Witness for backlog.fix.reviewer-supplement-frontmatter-shared-pair.
// scopeFrontmatterTargets in packages/mcp-rks/src/server/planner-llm.mjs built its "---" fence by
// hand. It must rewrite the frontmatter through splitNoteFrontmatter/joinNoteFrontmatter, return its
// input unchanged when nothing is dropped, and never normalize a CRLF note to LF.
// Reached through the exported, pure scopeSupplementInputs. No network, no LLM, no subprocess.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../packages/mcp-rks/src/shared/frontmatter.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    splitNoteFrontmatter: vi.fn(real.splitNoteFrontmatter),
    joinNoteFrontmatter: vi.fn(real.joinNoteFrontmatter),
  };
});

import {
  joinNoteFrontmatter,
  splitNoteFrontmatter,
} from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import { scopeSupplementInputs } from "../../packages/mcp-rks/src/server/planner-llm.mjs";

const ALPHA = "src/alpha.mjs";
const BETA = "src/beta.mjs";
const BODY_LINES = ["", "## Problem", "PROBLEM-MARKER", "## Solution", "SOLUTION-MARKER", ""];

const LF_IN = [
  "---",
  'id: "backlog.fix.sample"',
  "targetFiles:",
  `  - path: "${ALPHA}"`,
  '    op: "edit"',
  `  - path: "${BETA}"`,
  '    op: "edit"',
  'phase: "ready"',
  "---",
  ...BODY_LINES,
].join("\n");

// Written out by hand, not computed: the beta entry's two lines are gone and nothing else moved.
const LF_SCOPED =
  "---\n" +
  'id: "backlog.fix.sample"\n' +
  "targetFiles:\n" +
  '  - path: "src/alpha.mjs"\n' +
  '    op: "edit"\n' +
  'phase: "ready"\n' +
  "---\n" +
  "\n" +
  "## Problem\n" +
  "PROBLEM-MARKER\n" +
  "## Solution\n" +
  "SOLUTION-MARKER\n";

const SCOPED_FRONTMATTER =
  'id: "backlog.fix.sample"\n' +
  "targetFiles:\n" +
  '  - path: "src/alpha.mjs"\n' +
  '    op: "edit"\n' +
  'phase: "ready"';
const BODY = "\n\n## Problem\nPROBLEM-MARKER\n## Solution\nSOLUTION-MARKER\n";

const scope = (planningText, keepPaths) =>
  scopeSupplementInputs({
    planningText,
    keepPaths,
    enhancedRequirements: undefined,
    contextualRefs: [],
    enhancedEditableTargets: [],
  }).planningText;

describe("reviewer supplement frontmatter scoping uses the shared pair", () => {
  beforeEach(() => {
    splitNoteFrontmatter.mockClear();
    joinNoteFrontmatter.mockClear();
  });

  it("drops exactly the non-kept targetFiles entries from LF frontmatter and keeps every other byte", () => {
    expect(scope(LF_IN, [ALPHA])).toBe(LF_SCOPED);
  });

  it("rewrites LF frontmatter through splitNoteFrontmatter and joinNoteFrontmatter", () => {
    scope(LF_IN, [ALPHA]);
    expect(splitNoteFrontmatter).toHaveBeenCalledWith(LF_IN);
    expect(joinNoteFrontmatter).toHaveBeenCalledTimes(1);
    expect(joinNoteFrontmatter).toHaveBeenCalledWith(SCOPED_FRONTMATTER, BODY);
  });

  it("returns the input unchanged when every targetFiles entry is kept", () => {
    expect(scope(LF_IN, [ALPHA, BETA])).toBe(LF_IN);
    expect(joinNoteFrontmatter).not.toHaveBeenCalled();
  });

  it("returns the input unchanged when the frontmatter has no targetFiles key", () => {
    const text = ["---", 'id: "backlog.fix.sample"', 'phase: "ready"', "---", ...BODY_LINES].join("\n");
    expect(scope(text, [ALPHA])).toBe(text);
  });

  it("returns the input unchanged when there is no frontmatter", () => {
    const text = BODY_LINES.slice(1).join("\n");
    expect(scope(text, [ALPHA])).toBe(text);
  });

  it("returns a CRLF-fenced planningText with every CRLF intact", () => {
    const crlf = LF_IN.split("\n").join("\r\n");
    const out = scope(crlf, [ALPHA]);
    expect(out).toBe(crlf);
    expect(out).not.toMatch(/(^|[^\r])\n/);
    expect(out).toContain(BETA);
  });
});
