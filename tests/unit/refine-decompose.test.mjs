import { describe, it, expect, beforeEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { makeTempDir, writeFile, ensureDir } from "../helpers/tmp.mjs";
import { runRefineTool } from "../../packages/mcp-rks/src/server/refine.mjs";

describe("refine decompose handling", () => {
  let projectRoot;

  beforeEach(() => {
    projectRoot = makeTempDir("refine_decompose_test");
    ensureDir(path.join(projectRoot, "notes"));
    // Create a minimal .rks/project.json so tools don't error
    ensureDir(path.join(projectRoot, ".rks"));
    writeFile(path.join(projectRoot, ".rks", "project.json"), JSON.stringify({
      projectId: "test-project",
      branches: { working: "staging", integration: "staging", production: "main" }
    }));
  });

  it("refine suggests decompose for stories with many target files (fileCount > 5)", async () => {
    // AC count was removed as a signal — use fileCount > 5 to trigger decompose instead.
    const storyContent = `---
id: test-complex-story
status: not-implemented
targetFiles:
  - path: src/a.mjs
    op: edit
  - path: src/b.mjs
    op: edit
  - path: src/c.mjs
    op: edit
  - path: src/d.mjs
    op: edit
  - path: src/e.mjs
    op: edit
  - path: src/f.mjs
    op: edit
---

## Acceptance Criteria
- [ ] First criterion
- [ ] Second criterion
- [ ] Third criterion
- [ ] Fourth criterion
- [ ] Fifth criterion
`;
    writeFile(path.join(projectRoot, "notes", "test-complex-story.md"), storyContent);

    const result = await runRefineTool({ projectRoot, problemId: "test-complex-story" });

    expect(result.ok).toBe(true);
    // Size/tractability signals now surface plan-staging guidance, NOT a sibling decompose
    // (backlog.feat.reconcile-story-sizing-po-arch-planner / design.story-sizing-contract.md §3b).
    const decomposeSuggestion = result.advisory.find(s => s.type === "plan_staging");
    expect(decomposeSuggestion).toBeDefined();
    expect(decomposeSuggestion.priority).toBe("medium");
    expect(result.suggestions.find(s => s.type === "decompose")).toBeUndefined();
  });
  // backlog.feat.governor-state-machine-p3 (D-4): the rks_refine_apply decompose handler is
  // retired; its tests were removed. The plan_staging advisory above is the surviving behavior.
});
