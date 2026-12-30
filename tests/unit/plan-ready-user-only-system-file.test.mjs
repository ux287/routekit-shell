import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// backlog.feat.system-file-signed-apply-rail: rks_plan_ready blocks a user-only target in a routekit copy.
// The routekit fixture holds packages/mcp-rks/package.json; the child fixture does not. checkGuardClearance
// is replaced in-process with the clearance each project kind gives a story that lists CLAUDE.md.
const m = vi.hoisted(() => ({ clearance: null }));
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  checkGuardClearance: vi.fn(() => m.clearance),
}));
const { runPlanReadyTool } = await import("../../packages/mcp-rks/src/server/plan-ready.mjs");

const STORY = "backlog.feat.pr-user-only-fixture";
const CHECK = "user_only_system_file_target";
const temps = [];
afterEach(() => {
  for (const p of temps.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

function fixture(kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pr-user-only-${kind}-`));
  temps.push(root);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), "{}\n");
  if (kind === "routekit") {
    fs.mkdirSync(path.join(root, "packages", "mcp-rks"), { recursive: true });
    fs.writeFileSync(path.join(root, "packages", "mcp-rks", "package.json"), "{}\n");
  }
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "# rules\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "notes", `${STORY}.md`),
    `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "arch-approved"\ntargetFiles:\n  - path: "CLAUDE.md"\n    op: "edit"\n---\n\n## Target Files\n\n### CLAUDE.md\n@@SEARCH\n# rules\n@@REPLACE\n# rules, edited\n@@END\n`
  );
  return root;
}

describe("rks_plan_ready user-only system file targets", () => {
  it("a routekit-copy story listing a user-only file gets a blocking issue and a child story does not", async () => {
    const routekit = fixture("routekit");
    m.clearance = { clear: true, reason: "user_approved", files: ["CLAUDE.md"], projectKind: "routekit" };
    const res = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: routekit, readOnly: true });
    const hits = (res.issues || []).filter((i) => i.check === CHECK);
    expect(hits.map((i) => i.file)).toEqual(["CLAUDE.md"]);
    expect(hits[0].suggestion).toContain("rks_system_file_propose");
    expect(hits[0].suggestion).toContain(`routekit system-file apply ${STORY}`);
    expect(res.ok).not.toBe(true);

    const child = fixture("child");
    m.clearance = { clear: true, reason: "no_guard_files", files: [], projectKind: "child" };
    const childRes = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: child, readOnly: true });
    expect((childRes.issues || []).filter((i) => i.check === CHECK)).toEqual([]);

    // A clearance read that throws leaves no clearance, which is judged as a routekit copy.
    m.clearance = null;
    vi.mocked((await import("../../packages/mcp-rks/src/shared/guard-review-store.mjs")).checkGuardClearance).mockImplementationOnce(() => {
      throw new Error("unreadable");
    });
    const unknown = await runPlanReadyTool({ projectId: "test", problemId: STORY, projectRoot: child, readOnly: true });
    expect((unknown.issues || []).filter((i) => i.check === CHECK).map((i) => i.file)).toEqual(["CLAUDE.md"]);
  });
});
