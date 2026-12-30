/**
 * backlog.fix.preflight-core-skills-greens-unreadable-manifest
 *
 * The check-level witnesses whose absence let the defect survive. The pre-existing loader-only test in
 * tests/unit/preflight-core-skills.test.mjs asserts loadSkillsManifest's RETURN VALUE and never calls
 * checkGitReadiness, so nothing in the suite ever looked at core_skills.passed for a manifest that
 * could not be read. Every assertion here is driven through the real exported checkGitReadiness.
 *
 * Every fixture is a git repo: checkGitReadiness returns early at the git_repo gate for a non-git
 * projectRoot, so core_skills is not emitted at all there.
 *
 * ISOLATION. A committed fixture gets a reachable LOCAL bare origin (offline, the same technique as
 * preflight-git-readiness.test.mjs), prompt_drift is pointed at the fixture itself through
 * shellRootOverride (so it is not applicable: the project IS the shell it would be compared with),
 * and server_freshness is pinned with diskVersionOverride: LOADED_RKS_VERSION. The CONTROL tree is
 * therefore fully green under the rks_preflight handler's aggregation predicate, so any red in a
 * variant belongs to core_skills alone.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { checkGitReadiness, LOADED_RKS_VERSION } from "../../packages/mcp-rks/src/server/preflight.mjs";
import { loadSkillsManifest } from "../../packages/mcp-rks/src/shared/skills-manifest.mjs";

const TIMEOUT = 20_000;
const TEST_TIMEOUT = 60_000;
const g = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT });
// Fixture setup must not fail silently: a failed commit would leave an unborn HEAD that still greens
// the never-had-a-manifest case without witnessing the committed, untracked tree it is meant to.
const gOk = (cwd, args) => {
  const r = g(cwd, args);
  if (r.error || r.status !== 0) {
    throw new Error(`fixture setup failed: git ${args.join(" ")} (status ${r.status}): ${r.error?.message ?? r.stderr}`);
  }
  return r;
};

const tmps = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmps.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

const SKILLS = ["arch", "build", "promote"];
const VALID = { version: 1, skills: SKILLS, shellOnly: ["promote"] };

/**
 * ONE fixture shape, varied only in the manifest bytes. Every RED case below is this tree with a
 * different manifest, so a red can never be blamed on a genuinely missing skill.
 */
function tree({ raw = JSON.stringify(VALID), commit = true, deleteAfterCommit = false } = {}) {
  const root = mkTmp("rks-manifest-degrade-");
  for (const s of SKILLS) {
    const d = path.join(root, ".claude", "skills", s);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "SKILL.md"), `# ${s}\n`);
  }
  const manifestPath = path.join(root, ".routekit", "skills-manifest.json");
  if (raw !== null) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, raw);
  }
  gOk(root, ["init", "-b", "staging"]);
  gOk(root, ["config", "user.email", "qa@example.test"]);
  gOk(root, ["config", "user.name", "qa"]);
  if (commit) {
    gOk(root, ["add", "-A"]);
    gOk(root, ["commit", "-m", "fixture"]);
    // A reachable local bare origin, so github_remote is a real pass and the control is fully green.
    const origin = mkTmp("rks-manifest-degrade-origin-");
    gOk(origin, ["init", "--bare"]);
    gOk(root, ["remote", "add", "origin", origin]);
    gOk(root, ["push", "origin", "staging"]);
  }
  if (deleteAfterCommit) fs.rmSync(manifestPath, { force: true });
  return { root, manifestPath };
}

// projectJson is left empty deliberately and working_branch is never asserted: this story does not
// touch branch resolution. Fixtures are created on `staging`. The two overrides exist only for
// isolation (see the header) and are never themselves asserted on.
const readiness = (root) =>
  checkGitReadiness({
    projectRoot: root,
    projectJson: {},
    timeoutMs: TIMEOUT,
    diskVersionOverride: LOADED_RKS_VERSION,
    shellRootOverride: root,
  });

const coreSkills = (root) => readiness(root).find((c) => c.name === "core_skills");

// The rks_preflight handler's own aggregation predicate (handlers/planner.mjs): a row counts toward
// top-level ok when it is notApplicable or passed.
const admitted = (c) => c.notApplicable === true || Boolean(c.passed);
const failingNames = (checks) => new Set(checks.filter((c) => !admitted(c)).map((c) => c.name));

describe("core_skills — an unreadable manifest is not a pass", () => {
  it("CONTROL — a valid manifest with every skill on disk PASSES (the baseline each RED varies)", () => {
    const { root } = tree();
    expect(loadSkillsManifest(root).ok).toBe(true);
    const check = coreSkills(root);
    expect(check, "core_skills was not emitted — the git_repo gate was hit").toBeTruthy();
    expect(check.passed).toBe(true);
  }, TEST_TIMEOUT);

  it("RED — manifest_unparseable reds the check", () => {
    const { root, manifestPath } = tree({ raw: '{ "skills": ["arch"' });
    const m = loadSkillsManifest(root);
    expect(m.reason).toBe("manifest_unparseable");
    expect(typeof m.error === "string" && m.error.length > 0).toBe(true);
    const check = coreSkills(root);
    expect(check, "core_skills was not emitted").toBeTruthy();
    expect(check.passed).toBe(false);
    expect(typeof check.hint).toBe("string");
    expect(check.hint).toContain(manifestPath);
    expect(check.hint).toContain(m.error);
    // The file EXISTS. Saying "no manifest" about it is the reporting defect, not just terse prose.
    expect(check.detail).not.toMatch(/no manifest/i);
    expect(check.detail).toMatch(/could not be read/i);
  }, TEST_TIMEOUT);

  it("RED — manifest_malformed reds the check, for every malformed shape", () => {
    // Observations are collected per shape and asserted ONCE outside the iteration, so an empty
    // shape list can never pass silently (rks_exec static analysis: iteration_only_assertion).
    const shapes = ['{"version":1}', '{"skills":[]}', '{"skills":"arch"}'];
    const observed = shapes.map((raw) => {
      const { root, manifestPath } = tree({ raw });
      const check = coreSkills(root);
      return {
        raw,
        reason: loadSkillsManifest(root).reason,
        emitted: Boolean(check),
        passed: check?.passed,
        hintNamesPath: typeof check?.hint === "string" && check.hint.includes(manifestPath),
        detailSaysNoManifest: /no manifest/i.test(check?.detail ?? ""),
        detailSaysUnreadable: /could not be read/i.test(check?.detail ?? ""),
      };
    });
    expect(observed).toHaveLength(3);
    // The check object must be emitted before its passed value means anything.
    expect(observed.map((o) => o.emitted)).toEqual([true, true, true]);
    expect(observed).toEqual(
      shapes.map((raw) => ({
        raw,
        reason: "manifest_malformed",
        emitted: true,
        passed: false,
        hintNamesPath: true,
        detailSaysNoManifest: false,
        detailSaysUnreadable: true,
      })),
    );
  }, TEST_TIMEOUT);

  it("RED — a manifest tracked in HEAD but deleted from the worktree reds, with restore guidance", () => {
    const { root, manifestPath } = tree({ deleteAfterCommit: true });
    // Fixture preconditions: gone from the worktree, still present in HEAD's tree.
    expect(fs.existsSync(manifestPath)).toBe(false);
    expect(loadSkillsManifest(root).reason).toBe("manifest_missing");
    expect(g(root, ["ls-tree", "-r", "--name-only", "HEAD"]).stdout.split("\n")).toContain(
      ".routekit/skills-manifest.json",
    );
    const check = coreSkills(root);
    expect(check, "core_skills was not emitted").toBeTruthy();
    expect(check.passed).toBe(false);
    expect(typeof check.hint).toBe("string");
    expect(check.hint).toMatch(/git checkout HEAD --/);
    expect(check.hint).toContain(manifestPath);
  }, TEST_TIMEOUT);

  it("GREEN — a tree that NEVER had a manifest still degrades non-fatally", () => {
    const { root } = tree({ raw: null });
    expect(loadSkillsManifest(root).reason).toBe("manifest_missing");
    const check = coreSkills(root);
    expect(check, "core_skills was not emitted").toBeTruthy();
    expect(check.passed).toBe(true);
    expect(check.detail).toContain("manifest_missing");
  }, TEST_TIMEOUT);

  it("GREEN — unborn HEAD cannot answer the tracked probe and must not red", () => {
    const { root } = tree({ raw: null, commit: false });
    // Fixture precondition: HEAD really does not resolve.
    expect(g(root, ["rev-parse", "--verify", "HEAD"]).status).not.toBe(0);
    const check = coreSkills(root);
    expect(check, "core_skills must still be emitted on an unborn HEAD").toBeTruthy();
    expect(check.passed).toBe(true);
  }, TEST_TIMEOUT);

  it("SCOPE — a non-git projectRoot emits no core_skills check at all (early-return gate)", () => {
    const bare = mkTmp("rks-nongit-");
    const checks = readiness(bare);
    expect(checks.some((c) => c.name === "core_skills")).toBe(false);
    expect(checks.some((c) => c.name === "git_repo")).toBe(true);
  }, TEST_TIMEOUT);

  it("LOADER UNCHANGED — the three reasons are still exactly these", () => {
    expect(loadSkillsManifest(tree({ raw: null }).root).reason).toBe("manifest_missing");
    expect(loadSkillsManifest(tree({ raw: "{" }).root).reason).toBe("manifest_unparseable");
    expect(loadSkillsManifest(tree({ raw: "{}" }).root).reason).toBe("manifest_malformed");
  }, TEST_TIMEOUT);
});

describe("core_skills — the corrupt manifest reaches the top-level ok", () => {
  it("RED — the failing-check set gains EXACTLY core_skills when the manifest is corrupted", () => {
    // Failing means "not admitted by the handler predicate". The isolated control fails nothing, so
    // the delta is the whole corrupt failing set, and it must be core_skills alone.
    const a = failingNames(readiness(tree().root));
    const b = failingNames(readiness(tree({ raw: "{ not json" }).root));
    expect([...b].filter((n) => !a.has(n))).toEqual(["core_skills"]);
    expect([...a].filter((n) => !b.has(n))).toEqual([]);
  }, TEST_TIMEOUT);

  it("RED — the handler's aggregation is true for the control tree and false for the corrupt tree", () => {
    const control = readiness(tree().root);
    const corrupt = readiness(tree({ raw: "{ not json" }).root);
    // Anti-vacuity: the isolated control is FULLY admitted, so the corrupt tree's false can only come
    // from core_skills. Mirrors handlers/planner.mjs: notApplicable rows are excused.
    expect(control.every(admitted)).toBe(true);
    expect(corrupt.every(admitted)).toBe(false);
    const cs = corrupt.find((c) => c.name === "core_skills");
    expect(cs, "core_skills was not emitted").toBeTruthy();
    expect(cs.notApplicable).not.toBe(true);
    expect(cs.passed).toBe(false);
  }, TEST_TIMEOUT);

  it("WIRING — the rks_preflight handler feeds every returned check into the aggregation unfiltered", () => {
    const src = fs.readFileSync(
      new URL("../../packages/mcp-rks/src/server/handlers/planner.mjs", import.meta.url),
      "utf8",
    );
    // Full-source durable expressions only: no line number, no fixed-size slice.
    expect(src).toContain("for (const c of checkGitReadiness(");
    expect(src).toContain("checks.push(c);");
    expect(src).toContain("checks.every(c => c.notApplicable === true || c.advisory === true || c.passed)");
  });
});
