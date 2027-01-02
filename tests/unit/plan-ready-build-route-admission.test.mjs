/**
 * Witness for backlog.fix.build-route-conflict-found-before-exec.
 *
 * plan_ready must report, before planning, which build route refuses a story: on-rail exec
 * (isGovernancePath on a targetFile) and rks_guardrails_off (the off-rail path admission).
 * Per-route refusals are warnings; a story both routes refuse is a blocking issue.
 *
 * Pure filesystem. No subprocess spawns.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { runPlanReadyTool } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { isGovernancePath } from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import { evaluateOffRailPathAdmission } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { loadProjectProtectedConfig } from "../../packages/mcp-rks/src/server/project.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");

const created = [];

function makeProject({ offRail, targets, vcs, protectedYaml }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-build-route-"));
  created.push(dir);
  fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
  const projectJson = { id: "test" };
  if (offRail !== undefined) projectJson.offRail = offRail;
  if (vcs !== undefined) projectJson.vcs = vcs;
  fs.writeFileSync(path.join(dir, ".rks", "project.json"), JSON.stringify(projectJson, null, 2));
  if (protectedYaml !== undefined) {
    fs.writeFileSync(path.join(dir, ".rks", "protected-files.yml"), protectedYaml);
  }
  const yaml = targets.map((t) => `  - path: "${t}"\n    op: "edit"`).join("\n");
  const story = [
    "---",
    "id: backlog.test-story",
    "title: Test Story",
    "phase: ready",
    "targetFiles:",
    yaml,
    "testRequirements:",
    '  - "Test something"',
    "---",
    "## Problem",
    "Something.",
    "",
    "## Telemetry",
    "None.",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "notes", "backlog.test-story.md"), story);
  for (const t of targets) {
    const abs = path.join(dir, t);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "export const a = 1;\n");
  }
  return dir;
}

const run = (projectRoot) =>
  runPlanReadyTool({ projectId: "test", problemId: "backlog.test-story", projectRoot, readOnly: true });

const byCheck = (list, check) => (list || []).filter((x) => x.check === check);

const ADMIT_ALL = { enabled: true, roots: ["*"] };
const PACKAGES_ONLY = { enabled: true, roots: ["packages/*"] };

describe("plan_ready build-route admission", () => {
  afterEach(() => {
    while (created.length) fs.rmSync(created.pop(), { recursive: true, force: true });
  });

  it("warns build_route_onrail_refused naming a governance-path target while off-rail admits it", async () => {
    const root = makeProject({ offRail: ADMIT_ALL, targets: [".claude/settings.json"] });
    const result = await run(root);
    const w = byCheck(result.warnings, "build_route_onrail_refused");
    expect(w).toHaveLength(1);
    expect(w[0].targets).toContain(".claude/settings.json");
    expect(byCheck(result.issues, "build_route_none_admits")).toHaveLength(0);
    expect(byCheck(result.warnings, "build_route_offrail_refused")).toHaveLength(0);
  });

  it("warns build_route_offrail_refused with reason non_core_work when no offRail root matches", async () => {
    const root = makeProject({ offRail: PACKAGES_ONLY, targets: ["src/app.mjs"] });
    const result = await run(root);
    const w = byCheck(result.warnings, "build_route_offrail_refused");
    expect(w).toHaveLength(1);
    expect(w[0].reason).toBe("non_core_work");
    expect(w[0].targets).toContain("src/app.mjs");
    expect(byCheck(result.issues, "build_route_none_admits")).toHaveLength(0);
  });

  it("reports no build_route finding when offRail.enabled is false and on-rail admits the story", async () => {
    const root = makeProject({ offRail: { enabled: false }, targets: ["src/app.mjs"] });
    const result = await run(root);
    const all = [...(result.issues || []), ...(result.warnings || [])];
    expect(all.filter((x) => String(x.check).startsWith("build_route_"))).toHaveLength(0);
  });

  it("reports no build_route_offrail_refused for a vcs.contentOnly project whose story on-rail admits", async () => {
    const root = makeProject({ offRail: PACKAGES_ONLY, targets: ["packages/a.mjs"], vcs: { contentOnly: true } });
    // Precondition: the shared predicate refuses this project with off_rail_disabled.
    expect(evaluateOffRailPathAdmission(root, ["packages/a.mjs"]).reason).toBe("off_rail_disabled");
    const result = await run(root);
    expect(byCheck(result.warnings, "build_route_offrail_refused")).toHaveLength(0);
    expect(byCheck(result.issues, "build_route_none_admits")).toHaveLength(0);
  });

  it("still blocks with build_route_none_admits when off-rail is disabled and on-rail refuses", async () => {
    const root = makeProject({ offRail: { enabled: false }, targets: [".claude/settings.json"] });
    const result = await run(root);
    const issues = byCheck(result.issues, "build_route_none_admits");
    expect(issues).toHaveLength(1);
    expect(issues[0].offRailReason).toBe("off_rail_disabled");
    expect(issues[0].message).toContain(".claude/settings.json");
    const onRail = byCheck(result.warnings, "build_route_onrail_refused");
    expect(onRail).toHaveLength(1);
    expect(onRail[0].message).toContain("off_rail_disabled");
    expect(onRail[0].message).not.toContain("Build it off-rail");
    expect(result.ready).toBe(false);
  });

  it("still warns build_route_offrail_refused with reason invalid_offrail_config", async () => {
    const root = makeProject({ offRail: { enabled: "yes" }, targets: ["src/app.mjs"] });
    const result = await run(root);
    const w = byCheck(result.warnings, "build_route_offrail_refused");
    expect(w).toHaveLength(1);
    expect(w[0].reason).toBe("invalid_offrail_config");
  });

  it("build_route_onrail_refused advises off-rail only when off-rail admits the story", async () => {
    const admitRoot = makeProject({ offRail: ADMIT_ALL, targets: [".claude/settings.json"] });
    const admitW = byCheck((await run(admitRoot)).warnings, "build_route_onrail_refused");
    expect(admitW).toHaveLength(1);
    expect(admitW[0].message).toContain("Build it off-rail (guardrails-off).");

    const refuseRoot = makeProject({ offRail: PACKAGES_ONLY, targets: [".claude/settings.json"] });
    const refuseResult = await run(refuseRoot);
    const refuseW = byCheck(refuseResult.warnings, "build_route_onrail_refused");
    expect(refuseW).toHaveLength(1);
    expect(refuseW[0].message).not.toContain("Build it off-rail");
    expect(refuseW[0].message).toContain("non_core_work");
    expect(refuseW[0].message).toContain("build_route_none_admits");
    expect(byCheck(refuseResult.issues, "build_route_none_admits")).toHaveLength(1);
  });

  it("blocks with build_route_none_admits naming the target when both routes refuse", async () => {
    const root = makeProject({ offRail: PACKAGES_ONLY, targets: [".claude/settings.json"] });
    const result = await run(root);
    const issues = byCheck(result.issues, "build_route_none_admits");
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain(".claude/settings.json");
    expect(issues[0].message).toContain("non_core_work");
    expect(result.ready).toBe(false);
  });

  it("reports no build_route finding when both routes admit the story", async () => {
    const root = makeProject({ offRail: PACKAGES_ONLY, targets: ["packages/a.mjs"] });
    const result = await run(root);
    const all = [...(result.issues || []), ...(result.warnings || [])];
    expect(all.filter((x) => String(x.check).startsWith("build_route_"))).toHaveLength(0);
  });

  it("on-rail verdict agrees with isGovernancePath on the same inputs", async () => {
    // Each case passes isGovernancePath the protectedPatterns exec assembles from
    // loadProjectProtectedConfig (protected, then projectProtected). The protectedYaml cases make
    // that list non-empty, so a plan-ready that ignored .rks/protected-files.yml would disagree.
    const PROTECT_DOCS = "protected:\n  - \"docs/**\"\n";
    const PROJECT_PROTECT_SRC = "projectProtected:\n  - \"src/*.mjs\"\n";
    const cases = [
      { p: ".claude/settings.json" },
      { p: ".routekit/hooks/x.mjs" },
      { p: "src/app.mjs" },
      { p: "packages/a.mjs" },
      { p: "docs/readme.md" },
      { p: "docs/readme.md", protectedYaml: PROTECT_DOCS },
      { p: "src/app.mjs", protectedYaml: PROJECT_PROTECT_SRC },
      { p: "packages/a.mjs", protectedYaml: PROTECT_DOCS },
    ];
    const verdicts = [];
    let patternDecided = false;
    for (const c of cases) {
      const root = makeProject({ offRail: ADMIT_ALL, targets: [c.p], protectedYaml: c.protectedYaml });
      const cfg = loadProjectProtectedConfig(root);
      const patterns = [...(cfg.protected || []), ...(cfg.projectProtected || [])];
      const expected = isGovernancePath(root, c.p, patterns);
      if (expected && !isGovernancePath(root, c.p)) patternDecided = true;
      const result = await run(root);
      const reported = byCheck(result.warnings, "build_route_onrail_refused").length > 0;
      expect(reported, JSON.stringify(c)).toBe(expected);
      verdicts.push(expected);
    }
    expect(verdicts).toContain(true);
    expect(verdicts).toContain(false);
    // At least one refusal came only from a non-empty protected pattern.
    expect(patternDecided).toBe(true);
  });

  it("off-rail warning agrees with evaluateOffRailPathAdmission, except an off_rail_disabled posture on an on-rail-admitted story", async () => {
    const cases = [
      { offRail: PACKAGES_ONLY, targets: ["src/app.mjs"] },
      { offRail: PACKAGES_ONLY, targets: ["packages/a.mjs"] },
      { offRail: { enabled: false }, targets: ["src/app.mjs"] },
      { offRail: { enabled: "yes" }, targets: ["src/app.mjs"] },
      { offRail: undefined, targets: ["src/app.mjs"] },
      { offRail: undefined, targets: ["packages/a.mjs"] },
      { offRail: PACKAGES_ONLY, targets: ["packages/a.mjs"], vcs: { contentOnly: true } },
    ];
    const admitted = [];
    for (const c of cases) {
      const root = makeProject(c);
      const expected = evaluateOffRailPathAdmission(root, c.targets);
      const result = await run(root);
      const w = byCheck(result.warnings, "build_route_offrail_refused");
      // Every case target is on-rail admitted, so off_rail_disabled is the project's posture, not a warning.
      const expectWarning = expected.admitted === false && expected.reason !== "off_rail_disabled";
      expect(w.length > 0, JSON.stringify(c)).toBe(expectWarning);
      if (w.length > 0) expect(w[0].reason).toBe(expected.reason);
      admitted.push(expected.admitted);
    }
    expect(admitted).toContain(true);
    expect(admitted).toContain(false);
  });

  it("default core patterns admit a packages target and refuse a non-core set when offRail is absent", () => {
    // guardrailsOff's default-pattern admission (any core target admits) must survive the extraction.
    const root = makeProject({ offRail: undefined, targets: ["packages/mcp-rks/src/foo.mjs"] });
    expect(evaluateOffRailPathAdmission(root, ["packages/mcp-rks/src/foo.mjs"]).admitted).toBe(true);
    expect(evaluateOffRailPathAdmission(root, ["packages/mcp-rks/src/foo.mjs", "notes/foo.md"]).admitted).toBe(true);
    const refused = evaluateOffRailPathAdmission(root, ["notes/foo.md", "src/random.ts"]);
    expect(refused.admitted).toBe(false);
    expect(refused.reason).toBe("non_core_work");
  });

  it("plan-ready and rks_guardrails_off both call the shared predicates", () => {
    const planReadySrc = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/plan-ready.mjs"), "utf8");
    const auditSrc = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/guardrails-audit.mjs"), "utf8");
    expect(planReadySrc).toMatch(/import\s*\{[^}]*\bisGovernancePath\b[^}]*\}\s*from\s*["']\.\.\/exec\/command-runner\.mjs["']/);
    expect(planReadySrc).toMatch(/import\s*\{[^}]*\bevaluateOffRailPathAdmission\b[^}]*\}\s*from\s*["']\.\/guardrails-audit\.mjs["']/);
    expect(auditSrc).toMatch(/export function evaluateOffRailPathAdmission\(/);
    // One definition plus the posture call and the path call in guardrailsOff.
    const occurrences = auditSrc.match(/evaluateOffRailPathAdmission\(/g) || [];
    expect(occurrences.length).toBeGreaterThanOrEqual(3);
  });
});

describe("generated .cursor/hooks.json off-rail admission", () => {
  // backlog.fix.offrail-admits-rendered-cursor-hooks-json. The only read under the real .rks is this
  // read-only parse of offRail.roots.
  const REAL_ROOTS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".rks", "project.json"), "utf8")).offRail.roots;
  const HOOKS = ".cursor/hooks.json";
  const SETTINGS = ".claude/settings.json";
  const GENERATOR = "scripts/sync-cursor-hooks.mjs";
  const ABSENT = Symbol("offRail absent");
  const dirs = [];

  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
    while (created.length) fs.rmSync(created.pop(), { recursive: true, force: true });
  });

  function tempDir(prefix) {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    dirs.push(d);
    return d;
  }

  /** A configured-mode (or default-mode, with offRail undefined) root, optionally holding the generator. */
  function root({ offRail = { enabled: true, roots: REAL_ROOTS }, generator = true } = {}) {
    const dir = tempDir("rks-gen-hooks-admit-");
    fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
    const pj = { id: "test" };
    if (offRail !== ABSENT) pj.offRail = offRail;
    fs.writeFileSync(path.join(dir, ".rks", "project.json"), JSON.stringify(pj, null, 2));
    if (generator) writeGenerator(dir);
    return dir;
  }

  function writeGenerator(dir) {
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, GENERATOR), "// generator\n");
  }

  const admit = (dir, files) => evaluateOffRailPathAdmission(dir, files);
  const refusedOnly = (r, targets) => r.admitted === false && r.reason === "non_core_work" && JSON.stringify(r.refusedTargets) === JSON.stringify(targets);
  const rootsHoldCursorHooks = (roots) => roots.filter((r) => r.startsWith(".cursor/hooks") || [".cursor/*", ".cursor/", ".cursor", "*"].includes(r));

  it("AC1 admits settings plus .cursor/hooks.json under the real roots only while the generator exists", () => {
    expect(REAL_ROOTS.filter((r) => r.startsWith(".cursor/hooks"))).toEqual([]);
    const dir = root();
    expect(admit(dir, [SETTINGS, HOOKS]).admitted).toBe(true);
    expect(admit(dir, [HOOKS]).admitted).toBe(true);
    fs.rmSync(path.join(dir, GENERATOR));
    const both = admit(dir, [SETTINGS, HOOKS]);
    const alone = admit(dir, [HOOKS]);
    expect(both.admitted).toBe(false);
    expect(both.reason).toBe("non_core_work");
    expect(both.refusedTargets).toEqual([HOOKS]);
    expect(alone.admitted).toBe(false);
    expect(alone.reason).toBe("non_core_work");
    expect(alone.refusedTargets).toEqual([HOOKS]);
  });

  it("AC2 refuses a .cursor sibling and lists only the sibling in refusedTargets", () => {
    const dir = root();
    const sibling = admit(dir, [HOOKS, ".cursor/other.json"]);
    expect(sibling.admitted).toBe(false);
    expect(sibling.reason).toBe("non_core_work");
    expect(sibling.refusedTargets).toEqual([".cursor/other.json"]);
    const cli = admit(dir, [".cursor/cli.json"]);
    expect(cli.admitted).toBe(false);
    expect(cli.reason).toBe("non_core_work");
    expect(cli.refusedTargets).toEqual([".cursor/cli.json"]);
    expect(admit(dir, [HOOKS]).admitted).toBe(true);
  });

  it("AC3 refuses every non-exact variant of .cursor/hooks.json and lists only the variant", () => {
    const VARIANTS = [
      ".cursor/hooks.json.bak",
      ".cursor/hooks.jsonx",
      "./.cursor/hooks.json",
      ".cursor/hooks.json/",
      ".cursor/",
      ".cursor/*",
      ".cursor/hooks.*",
      ".Cursor/hooks.json",
      ".cursor/HOOKS.json",
    ];
    const dir = root();
    const failures = [];
    for (const v of VARIANTS) {
      if (!refusedOnly(admit(dir, [v]), [v])) failures.push(`${v} alone`);
      if (!refusedOnly(admit(dir, [HOOKS, v]), [v])) failures.push(`${v} paired`);
    }
    expect(failures).toEqual([]);
    expect(admit(dir, [HOOKS]).admitted).toBe(true);
  });

  it("AC4 refuses .cursor/hooks.json in any target set when the generator is absent", () => {
    const bare = root({ generator: false });
    const otherScript = root({ generator: false });
    fs.mkdirSync(path.join(otherScript, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(otherScript, "scripts", "sync-hooks.mjs"), "// other\n");
    const verdicts = [bare, otherScript].flatMap((dir) => [admit(dir, [HOOKS]), admit(dir, [SETTINGS, HOOKS])]);
    expect(verdicts.filter((r) => !refusedOnly(r, [HOOKS]))).toEqual([]);
    writeGenerator(otherScript);
    expect(admit(otherScript, [HOOKS]).admitted).toBe(true);
    expect(admit(otherScript, [SETTINGS, HOOKS]).admitted).toBe(true);
  });

  it("AC5 the real offRail.roots carries no .cursor/hooks, .cursor or catch-all root", () => {
    expect(rootsHoldCursorHooks(REAL_ROOTS)).toEqual([]);
    expect(rootsHoldCursorHooks([...REAL_ROOTS, HOOKS])).toEqual([HOOKS]);
  });

  it("AC6 default mode returns the same result with and without the generator", () => {
    const withGen = root({ offRail: ABSENT, generator: true });
    const without = root({ offRail: ABSENT, generator: false });
    expect(JSON.parse(fs.readFileSync(path.join(withGen, ".rks", "project.json"), "utf8")).offRail).toBeUndefined();
    expect(admit(withGen, [HOOKS])).toEqual(admit(without, [HOOKS]));
    expect(admit(withGen, [SETTINGS, HOOKS])).toEqual(admit(without, [SETTINGS, HOOKS]));
    // Pin the literal default-mode verdict: neither target set is core work, so both roots refuse.
    const DEFAULT_MODE_MESSAGE = "This work can be done on-rail with MCP tools. See guidance for alternatives.";
    const pinnedTargetSets = [[HOOKS], [SETTINGS, HOOKS]];
    const pinnedRoots = [withGen, without];
    const actualVerdicts = [];
    const expectedVerdicts = [];
    for (const dir of pinnedRoots) {
      for (const files of pinnedTargetSets) {
        const r = admit(dir, files);
        actualVerdicts.push({ admitted: r.admitted, reason: r.reason, refusedTargets: r.refusedTargets, message: r.message });
        expectedVerdicts.push({ admitted: false, reason: "non_core_work", refusedTargets: [...files], message: DEFAULT_MODE_MESSAGE });
      }
    }
    expect(actualVerdicts).toHaveLength(4);
    expect(actualVerdicts).toEqual(expectedVerdicts);
    // Negative control: configured mode with the real roots flips on the same toggle.
    expect(admit(root(), [HOOKS]).admitted).not.toBe(admit(root({ generator: false }), [HOOKS]).admitted);
  });

  it("AC7 plan_ready clears build_route_none_admits for the generated file and raises it for a sibling or a missing generator", async () => {
    const offRail = { enabled: true, roots: [".claude/*", "packages/*"] };
    const three = [SETTINGS, HOOKS, "packages/a.mjs"];
    const clear = makeProject({ offRail, targets: three });
    writeGenerator(clear);
    const clearResult = await run(clear);
    expect(byCheck(clearResult.issues, "build_route_none_admits")).toHaveLength(0);
    expect(byCheck(clearResult.warnings, "build_route_offrail_refused")).toHaveLength(0);

    const sibling = makeProject({ offRail, targets: [...three, ".cursor/other.json"] });
    writeGenerator(sibling);
    const siblingResult = await run(sibling);
    expect(byCheck(siblingResult.issues, "build_route_none_admits")).toHaveLength(1);
    const siblingW = byCheck(siblingResult.warnings, "build_route_offrail_refused");
    expect(siblingW).toHaveLength(1);
    expect(siblingW[0].reason).toBe("non_core_work");
    expect(siblingW[0].targets).toContain(".cursor/other.json");
    expect(siblingW[0].targets).not.toContain(HOOKS);

    const noGen = makeProject({ offRail, targets: three });
    const noGenResult = await run(noGen);
    expect(byCheck(noGenResult.issues, "build_route_none_admits")).toHaveLength(1);
    const noGenW = byCheck(noGenResult.warnings, "build_route_offrail_refused");
    expect(noGenW).toHaveLength(1);
    expect(noGenW[0].targets).toContain(HOOKS);
  });

  it("guardrailsOff with the real roots denies .cursor/hooks.json without the generator and passes path admission with it", async () => {
    const { guardrailsOff } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    const problemId = "backlog.test-generated-hooks";
    const seedRoot = (generator) => {
      const dir = root({ generator });
      fs.mkdirSync(path.join(dir, ".routekit", "hooks"), { recursive: true });
      fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
      const note = [
        "---",
        `id: "${problemId}"`,
        'title: "Test"',
        'desc: "test"',
        'phase: "arch-approved"',
        "targetFiles:",
        `  - path: "${HOOKS}"`,
        '    op: "edit"',
        '    desc: "test"',
        "---",
        "",
        "## Problem",
        "test",
      ].join("\n");
      fs.writeFileSync(path.join(dir, "notes", `${problemId}.md`), note);
      return dir;
    };
    const denied = await guardrailsOff(seedRoot(false), "test", "all", problemId, "test-project");
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe("non_core_work");
    const passed = await guardrailsOff(seedRoot(true), "test", "all", problemId, "test-project");
    expect(passed.reason).not.toBe("non_core_work");
  });

  it("AC14 admits the generated file only when the generator path is a regular file", () => {
    const outside = tempDir("rks-gen-hooks-outside-");
    const realFile = path.join(outside, "real.mjs");
    fs.writeFileSync(realFile, "// real\n");
    const genPath = (dir) => path.join(dir, GENERATOR);
    const SHAPES = [
      { name: "directory", make: (dir) => fs.mkdirSync(genPath(dir), { recursive: true }) },
      { name: "symlink to a regular file", make: (dir) => { fs.mkdirSync(path.join(dir, "scripts")); fs.symlinkSync(realFile, genPath(dir)); } },
      { name: "dangling symlink", make: (dir) => { fs.mkdirSync(path.join(dir, "scripts")); fs.symlinkSync(path.join(outside, "missing.mjs"), genPath(dir)); } },
      { name: "scripts is a regular file", make: (dir) => fs.writeFileSync(path.join(dir, "scripts"), "not a dir\n") },
    ];
    const failures = [];
    const fixed = [];
    for (const s of SHAPES) {
      const dir = root({ generator: false });
      s.make(dir);
      for (const files of [[HOOKS], [SETTINGS, HOOKS]]) {
        let r;
        try {
          r = admit(dir, files);
        } catch (e) {
          failures.push(`${s.name} ${files.join("+")}: threw ${e.message}`);
          continue;
        }
        if (!refusedOnly(r, [HOOKS])) failures.push(`${s.name} ${files.join("+")}: ${JSON.stringify(r.refusedTargets)} ${r.reason}`);
      }
      // Positive control: a regular file at the same path admits.
      fs.rmSync(path.join(dir, "scripts"), { recursive: true, force: true });
      writeGenerator(dir);
      fixed.push(admit(dir, [HOOKS]).admitted && admit(dir, [SETTINGS, HOOKS]).admitted);
    }
    expect(failures).toEqual([]);
    expect(fixed).toEqual([true, true, true, true]);
  });
});

describe("plan_ready off-rail verdict agrees with the real rks_guardrails_off", () => {
  let guardrailsOff;
  const roots = [];

  function seed({ offRail, vcs, targets }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-build-route-off-"));
    roots.push(dir);
    fs.mkdirSync(path.join(dir, ".rks"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".routekit", "hooks"), { recursive: true });
    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    const pj = {};
    if (offRail !== undefined) pj.offRail = offRail;
    if (vcs !== undefined) pj.vcs = vcs;
    fs.writeFileSync(path.join(dir, ".rks", "project.json"), JSON.stringify(pj, null, 2));
    const problemId = "backlog.test-route-agreement";
    const note = [
      "---",
      `id: "${problemId}"`,
      'title: "Test"',
      'desc: "test"',
      'phase: "arch-approved"',
      "targetFiles:",
      ...targets.flatMap((p) => [`  - path: "${p}"`, '    op: "edit"', '    desc: "test"']),
      "---",
      "",
      "## Problem",
      "test",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "notes", `${problemId}.md`), note);
    return { dir, problemId };
  }

  afterEach(() => {
    while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true });
  });

  const REFUSED = [
    { name: "non_core_work", offRail: PACKAGES_ONLY, targets: ["src/app.mjs"], reason: "non_core_work" },
    { name: "disabled", offRail: { enabled: false }, targets: ["src/app.mjs"], reason: "off_rail_disabled" },
    { name: "contentOnly", offRail: PACKAGES_ONLY, vcs: { contentOnly: true }, targets: ["packages/a.mjs"], reason: "off_rail_disabled" },
    { name: "invalid config", offRail: { enabled: "yes" }, targets: ["src/app.mjs"], reason: "invalid_offrail_config" },
    { name: "default-mode non-core", offRail: undefined, targets: ["notes/foo.md", "src/random.ts"], reason: "non_core_work" },
  ];

  for (const c of REFUSED) {
    it(`refuses with the predicate's reason: ${c.name}`, async () => {
      ({ guardrailsOff } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs"));
      const { dir, problemId } = seed(c);
      const predicate = evaluateOffRailPathAdmission(dir, c.targets);
      expect(predicate.admitted).toBe(false);
      expect(predicate.reason).toBe(c.reason);
      const off = await guardrailsOff(dir, "test", "all", problemId, "test-project");
      expect(off.ok).toBe(false);
      expect(off.reason).toBe(predicate.reason);
    });
  }

  it("admitted story: the predicate admits and guardrailsOff refuses with none of the path reasons", async () => {
    ({ guardrailsOff } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs"));
    const { dir, problemId } = seed({ offRail: PACKAGES_ONLY, targets: ["packages/a.mjs"] });
    expect(evaluateOffRailPathAdmission(dir, ["packages/a.mjs"]).admitted).toBe(true);
    const off = await guardrailsOff(dir, "test", "all", problemId, "test-project");
    expect(["non_core_work", "off_rail_disabled", "invalid_offrail_config"]).not.toContain(off.reason);
  });
});
