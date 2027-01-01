import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { makeTempDir } from "../helpers/tmp.mjs";

// backlog.feat.system-file-signed-apply-rail: rks_exec pre-flight refuses user-only system file targets.
// Pattern: tests/integration/exec-commit-protected-paths.test.mjs (loadContext mocked so the live project
// registry is never read; embedScopedFiles and guardrailsOff/On stubbed). exec.mjs is the real module. Every
// git spawn passes timeout: GIT_TIMEOUT. The run_command write and commit cases are judged by the dependency's
// final-point check, guardWritesNotCleared, which this story makes refuse every user-only file in a routekit
// copy whatever the allowance lists; those cases assert that function and its call site in exec.mjs. runApplyTool
// is called with the railProjectKind rks_exec would pass: "routekit" or "child" from a story's clearance, and
// undefined for a no-story run, a forced call or a story whose clearance threw (QA 2026-12-28).
const h = vi.hoisted(() => ({ root: null }));
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async (projectId) => ({ record: { id: projectId, root: h.root }, projectJson: { baseBranch: "staging" } })),
}));
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));
vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  guardrailsOff: vi.fn(async () => ({ ok: true })),
  guardrailsOn: vi.fn(async () => ({ ok: true })),
}));
const { runApplyTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const { guardWritesNotCleared, isGuardPath } = await import("../../packages/mcp-rks/src/shared/guard-surface.mjs");
const { applyFixPlan } = await import("../../packages/mcp-rks/src/server/fix-planner.mjs");

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const EXEC_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/exec.mjs"), "utf8");
const GIT_TIMEOUT = 15_000;
const cleanup = [];

const git = (root, args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

function makeRepo(tag) {
  const root = makeTempDir(`user-only-${tag}`);
  cleanup.push(root);
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "# rules\n");
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/*\n!.rks/plans/\n");
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.hooksPath", ".git/hooks"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "baseline"]);
  h.root = root;
  return root;
}

function writePlan(root, label, steps) {
  const runDir = path.join(root, ".rks", "runs", `2026-12-28T00-00-00-000Z_${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: "user-only", timestamps: {}, telemetry: { outcome: "planned" } }));
  return label;
}

async function refusal(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

const EARLY = { action: "create_file", path: "early.txt", content: "early\n", title: "early" };
const exists = (root, rel) => fs.existsSync(path.join(root, rel));

let errSpy;
beforeEach(() => {
  h.root = null;
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errSpy?.mockRestore();
  for (const p of cleanup.splice(0)) {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("rks_exec user-only system file pre-flight", () => {
  it("refuses CLAUDE.md, template CLAUDE.md, settings and produces entries before any step writes, with the rail message", async () => {
    const steps = [
      { action: "edit_file", path: "CLAUDE.md", content: "# new\n", title: "claude" },
      { action: "create_file", path: "templates/base/CLAUDE.md", content: "# t\n", title: "template" },
      { action: "create_file", path: ".claude/settings.json", content: "{}\n", title: "settings" },
      { action: "run_command", command: "node x.mjs", title: "produces-template", produces: ["templates/base/CLAUDE.md"] },
      { action: "run_command", command: "node x.mjs", title: "produces-settings", produces: [".claude/settings.json"] },
      { action: "create_file", path: "templates/generic/CLAUDE.md", content: "# t\n", title: "generic-template" },
      { action: "create_file", path: ".claude/settings.local.json", content: "{}\n", title: "settings-local" },
      { action: "run_command", command: "node x.mjs", title: "produces-docs", produces: ["docs/CLAUDE.md"] },
    ];
    // "story": what rks_exec passes for a story whose clearance is user_approved in a routekit copy with files
    // holding the step's path. "no-story": a plan with no problemId (railProjectKind undefined, routekit treatment).
    const modes = [
      { name: "story", rail: "routekit", allowed: (p) => [p] },
      { name: "no-story", rail: undefined, allowed: () => [] },
    ];
    const failures = [];
    let cases = 0;
    for (const mode of modes) {
      for (const [i, step] of steps.entries()) {
        cases += 1;
        const target = step.action === "run_command" ? step.produces[0] : step.path;
        const root = makeRepo(`preflight-${mode.name}-${i}`);
        const label = writePlan(root, `preflight-${mode.name}-${i}`, [EARLY, step]);
        const err = await refusal(runApplyTool({ projectId: "user-only", label, force: true, guardProjectKind: "routekit", guardAllowedFiles: mode.allowed(target), railProjectKind: mode.rail }));
        const msg = err ? String(err.message) : "";
        const targetUntouched = target === "CLAUDE.md" ? fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8") === "# rules\n" : !exists(root, target);
        const ok = err !== null && err.code === ErrorCode.InvalidRequest && msg.includes("step 1") && msg.includes(target)
          && msg.includes("user-only system file") && msg.includes("rks_system_file_propose") && msg.includes("routekit system-file apply <storyId>")
          && /off-rail/i.test(msg) && !msg.includes("guard_write_not_cleared")
          && !exists(root, "early.txt") && fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8") === "# rules\n" && targetUntouched;
        if (!ok) failures.push(`${mode.name}/${step.title}: ${msg}`);
      }
    }
    expect(failures).toEqual([]);
    expect(cases).toBe(16);
  }, 240_000);

  it("the final-point check exec.mjs runs on a run_command's written paths never clears CLAUDE.md in a routekit copy", () => {
    for (const rel of ["CLAUDE.md", "docs/CLAUDE.md", ".claude/settings.json"]) {
      expect(isGuardPath(rel), rel).toBe(true);
      expect(guardWritesNotCleared({ paths: [rel], projectKind: "routekit", allowedGuardFiles: [rel] }), rel).toEqual([rel]);
    }
    expect(guardWritesNotCleared({ paths: ["packages/hooks/x.mjs"], projectKind: "routekit", allowedGuardFiles: ["packages/hooks/x.mjs"] })).toEqual([]);
    expect(EXEC_SRC).toContain("guardWritesNotCleared(");
  });

  it("applyFixPlan refuses a CLAUDE.md fix step even when the allowance lists it", async () => {
    const root = makeRepo("fix");
    const label = writePlan(root, "fix", [EARLY]);
    const runDir = path.join(root, ".rks", "runs", `2026-12-28T00-00-00-000Z_${label}`);
    // applyFixPlan is called directly with the dependency's parameters: projectKind and allowedGuardFiles.
    const res = await applyFixPlan({
      projectId: "user-only",
      projectRoot: root,
      runDir,
      attemptNumber: 2,
      projectKind: "routekit",
      allowedGuardFiles: ["CLAUDE.md"],
      plan: { isFixPlan: true, steps: [EARLY, { action: "edit_file", path: "CLAUDE.md", content: "# fixed\n", title: "fix" }] },
    });
    expect(res.ok).toBe(false);
    expect(res.appliedFiles ?? []).toEqual([]);
    expect(JSON.stringify(res)).toContain("CLAUDE.md");
    expect(exists(root, "early.txt")).toBe(false);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  }, 60_000);

  it("applyFixPlan in a child adds no rail refusal for CLAUDE.md outside the managed block", async () => {
    // QA, aborted build of 2026-12-29: applyFixPlan never calls runApplyTool, so a child fix plan meets only the
    // dependency's guardWritesNotCleared child branch. makeRepo writes no packages/mcp-rks/package.json (a child).
    const root = makeRepo("fix-child");
    const label = writePlan(root, "fix-child", [EARLY]);
    const runDir = path.join(root, ".rks", "runs", `2026-12-28T00-00-00-000Z_${label}`);
    let observed;
    try {
      observed = JSON.stringify(await applyFixPlan({
        projectId: "user-only",
        projectRoot: root,
        runDir,
        attemptNumber: 2,
        projectKind: "child",
        allowedGuardFiles: [],
        plan: { isFixPlan: true, steps: [{ action: "edit_file", path: "CLAUDE.md", content: "# rules\nmine\n", title: "mine" }] },
      }));
    } catch (err) {
      observed = String(err && err.message);
    }
    expect(exists(root, "packages/mcp-rks/package.json")).toBe(false);
    expect(typeof observed).toBe("string");
    expect(observed).not.toContain("user-only system file");
    expect(observed).not.toContain("rks_system_file_propose");
  }, 60_000);

  it("the final-point check never clears a committed CLAUDE.md in a routekit copy, and an unknown kind clears nothing", () => {
    const committed = ["src/ok.js", "CLAUDE.md"];
    expect(guardWritesNotCleared({ paths: committed, projectKind: "routekit", allowedGuardFiles: ["CLAUDE.md"] })).toEqual(["CLAUDE.md"]);
    expect(guardWritesNotCleared({ paths: committed, projectKind: undefined, allowedGuardFiles: ["CLAUDE.md"] })).toEqual(committed);
  });

  it("in a child a plan step editing CLAUDE.md outside the managed block is not refused by the rail check", async () => {
    const step = { action: "edit_file", path: "CLAUDE.md", content: "# rules\nmine\n", title: "mine" };
    const childRoot = makeRepo("child");
    const childLabel = writePlan(childRoot, "child", [step]);
    const childErr = await refusal(runApplyTool({ projectId: "user-only", label: childLabel, force: true, guardProjectKind: "child", guardAllowedFiles: [], railProjectKind: "child" }));
    const childMsg = childErr ? String(childErr.message) : "";
    // Positive control, made after the child run because loadContext answers the latest makeRepo root: the same
    // step with no railProjectKind (a no-story run) is refused by the rail check.
    const controlRoot = makeRepo("child-control");
    const controlLabel = writePlan(controlRoot, "child-control", [step]);
    const controlErr = await refusal(runApplyTool({ projectId: "user-only", label: controlLabel, force: true, guardProjectKind: "child", guardAllowedFiles: [] }));
    expect(childMsg).not.toContain("user-only system file");
    expect(childMsg).not.toContain("rks_system_file_propose");
    expect(controlErr).not.toBeNull();
    expect(controlErr.message).toContain("user-only system file");
    expect(fs.readFileSync(path.join(controlRoot, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  }, 60_000);

  it("a no-story plan in a child is refused by the rail check and names guard_change_in_child and the user's own editor", async () => {
    const root = makeRepo("nostory");
    const label = writePlan(root, "nostory", [EARLY, { action: "create_file", path: ".claude/settings.json", content: "{}\n", title: "settings" }]);
    const err = await refusal(runApplyTool({ projectId: "user-only", label, force: true, guardProjectKind: "child", guardAllowedFiles: [] }));
    expect(err).not.toBeNull();
    expect(err.message).toContain("user-only system file");
    expect(err.message).toContain("rks_system_file_propose");
    expect(err.message).toContain("step 1");
    expect(err.message).toContain(".claude/settings.json");
    expect(err.message).toMatch(/off-rail/i);
    expect(err.message).toContain("guard_change_in_child");
    expect(err.message).toContain("own editor");
    expect(exists(root, "early.txt")).toBe(false);
    expect(exists(root, ".claude/settings.json")).toBe(false);
  }, 60_000);

  it("a plan for a story whose clearance throws is refused by the rail check as a routekit copy", async () => {
    expect(EXEC_SRC).toContain("ctx.railProjectKind = problemId && guardClearance ? guardClearance.projectKind : undefined;");
    const root = makeRepo("throws");
    const label = writePlan(root, "throws", [{ action: "edit_file", path: ".claude/settings.json", content: "{}\n", title: "s" }]);
    const err = await refusal(runApplyTool({ projectId: "user-only", label, force: true, guardProjectKind: "routekit", guardAllowedFiles: [".claude/settings.json"], railProjectKind: undefined }));
    expect(err).not.toBeNull();
    expect(err.message).toContain("user-only system file");
    expect(err.message).toContain("rks_system_file_propose");
  }, 60_000);
});
