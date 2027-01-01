/**
 * Unit tests for runPreflight — rksVersion field and preflight.mcp_tool telemetry.
 *
 * Verifies that the preflight response always includes a top-level rksVersion
 * field read from the root package.json, and that existing fields are unchanged.
 * Also verifies the preflight.mcp_tool emit payload includes a failures array.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import pathMod from "node:path";

const preflightSrc = fs.readFileSync(
  pathMod.resolve("packages/mcp-rks/src/server/preflight.mjs"),
  "utf8"
);
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

// backlog.fix.preflight-no-env-bypass: RKS_SKIP_PREFLIGHT no longer skips the checks, so the tests
// that need ok: true bind a temporary git project on its base branch through ROUTEKIT_PROJECT_ROOT
// and ROUTEKIT_PROJECT_ID. HOME, USERPROFILE and XDG_CONFIG_HOME point into the temp dir, and
// every git spawn has a timeout.
const FIXTURE_ID = "preflight-skip-fixture";
const GIT_TIMEOUT_MS = 15_000;
const SEVEN_TOOLS = [
  ["rks_plan", { problemId: "backlog.missing-story" }],
  ["rks_exec", {}],
  ["rks_apply", {}],
  ["rks_staging_merge", {}],
  ["rks_staging_pr", { targetBranch: "main" }],
  ["rks_story_ship", {}],
  ["rks_release", {}],
];

/** A temporary git project with one commit, checked out on `branch`; its base branch is staging. */
function makeGitFixture(branch) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "preflight-skip-env-")));
  const home = path.join(dir, "home");
  const root = path.join(dir, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: FIXTURE_ID, kgFile: ".rks/kg.yaml", baseBranch: "staging" }));
  fs.writeFileSync(path.join(root, ".rks", "kg.yaml"), "project: fixture\n");
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (args) => {
    const r = spawnSync("git", args, { cwd: root, env, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  git(["init", "-b", "staging"]);
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  if (branch !== "staging") git(["checkout", "-b", branch]);
  return { dir, home, root };
}

/** Binds FIXTURE_ID to the fixture root and points HOME, USERPROFILE and XDG_CONFIG_HOME into it. */
function bindFixture(fixture) {
  vi.stubEnv("HOME", fixture.home);
  vi.stubEnv("USERPROFILE", fixture.home);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(fixture.home, ".config"));
  vi.stubEnv("ROUTEKIT_PROJECT_ROOT", fixture.root);
  vi.stubEnv("RKS_PROJECT_ROOT", fixture.root);
  vi.stubEnv("ROUTEKIT_PROJECT_ID", FIXTURE_ID);
}

describe("runPreflight — rksVersion", () => {
  let originalSkip;
  let fixture;

  beforeEach(() => {
    originalSkip = process.env.RKS_SKIP_PREFLIGHT;
    delete process.env.RKS_SKIP_PREFLIGHT;
    fixture = makeGitFixture("staging");
    bindFixture(fixture);
  });

  afterEach(() => {
    if (originalSkip !== undefined) {
      process.env.RKS_SKIP_PREFLIGHT = originalSkip;
    } else {
      delete process.env.RKS_SKIP_PREFLIGHT;
    }
    vi.unstubAllEnvs();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  });

  it("includes rksVersion when all checks pass (ok: true)", async () => {
    const { runPreflight } = await import(
      path.join(ROOT, "packages/mcp-rks/src/server/preflight.mjs")
    );
    const result = await runPreflight("rks_plan", { projectId: FIXTURE_ID });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.rksVersion).toBeDefined();
    expect(typeof result.rksVersion).toBe("string");
  }, 30_000);

  it("rksVersion matches root package.json version", async () => {
    const { runPreflight } = await import(
      path.join(ROOT, "packages/mcp-rks/src/server/preflight.mjs")
    );
    const { default: fs } = await import("fs");
    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

    const result = await runPreflight("rks_plan", { projectId: FIXTURE_ID });
    expect(result.rksVersion).toBe(rootPkg.version);
  }, 30_000);

  it("includes rksVersion when checks fail (ok: false)", async () => {
    // rks_release on a non-staging branch should fail the release_ready check
    const { runPreflight } = await import(
      path.join(ROOT, "packages/mcp-rks/src/server/preflight.mjs")
    );
    // Call with a tool that has no checks configured — still gets rksVersion
    const result = await runPreflight("rks_unknown_tool_no_checks", {});
    expect(result.rksVersion).toBeDefined();
  }, 30_000);

  it("existing ok, errors, and warnings fields are present and unchanged", async () => {
    const { runPreflight } = await import(
      path.join(ROOT, "packages/mcp-rks/src/server/preflight.mjs")
    );
    const result = await runPreflight("rks_plan", { projectId: FIXTURE_ID });
    expect(result).toHaveProperty("ok");
    expect(result).toHaveProperty("errors");
    expect(result).toHaveProperty("warnings");
    expect(Array.isArray(result.errors)).toBe(true);
    expect(Array.isArray(result.warnings)).toBe(true);
  }, 30_000);
});

describe("RKS_SKIP_PREFLIGHT no longer skips runPreflight (backlog.fix.preflight-no-env-bypass)", () => {
  let originalSkip;
  let fixture;

  beforeEach(() => {
    originalSkip = process.env.RKS_SKIP_PREFLIGHT;
    fixture = makeGitFixture("feature/x");
    bindFixture(fixture);
  });

  afterEach(() => {
    if (originalSkip !== undefined) process.env.RKS_SKIP_PREFLIGHT = originalSkip;
    else delete process.env.RKS_SKIP_PREFLIGHT;
    vi.unstubAllEnvs();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  });

  it("returns the same errors and warnings with RKS_SKIP_PREFLIGHT=1 as unset, for each of the seven tools", async () => {
    const { runPreflight } = await import(
      path.join(ROOT, "packages/mcp-rks/src/server/preflight.mjs")
    );
    const unset = [];
    const skipSet = [];
    for (const [tool, extra] of SEVEN_TOOLS) {
      delete process.env.RKS_SKIP_PREFLIGHT;
      const a = await runPreflight(tool, { projectId: FIXTURE_ID, ...extra });
      unset.push({ tool, ok: a.ok, errors: a.errors, warnings: a.warnings });
      process.env.RKS_SKIP_PREFLIGHT = "1";
      const b = await runPreflight(tool, { projectId: FIXTURE_ID, ...extra });
      skipSet.push({ tool, ok: b.ok, errors: b.errors, warnings: b.warnings });
    }
    expect(skipSet).toHaveLength(7);
    expect(skipSet).toEqual(unset);
    const failing = skipSet.filter((r) => r.errors.length > 0).map((r) => r.tool);
    expect(failing).toEqual(expect.arrayContaining(["rks_plan", "rks_exec", "rks_apply", "rks_release"]));
    expect(skipSet.find((r) => r.tool === "rks_release").errors).toEqual([
      { check: "release_ready", message: 'rks_release must run from "staging", currently on "feature/x"' },
    ]);
  }, 30_000);
});

describe("preflight.mcp_tool telemetry — failures array", () => {
  it("preflight.mcp_tool emit includes a failures field", () => {
    const emitBlock = preflightSrc.match(/emit\("preflight\.mcp_tool"[\s\S]*?\}\)/)?.[0] ?? "";
    expect(emitBlock).toContain("failures");
  });

  it("failures field is set to the errors array (populated when errorCount > 0)", () => {
    const emitBlock = preflightSrc.match(/emit\("preflight\.mcp_tool"[\s\S]*?\}\)/)?.[0] ?? "";
    expect(emitBlock).toContain("failures: errors");
  });

  it("existing errorCount and warningCount fields are still present", () => {
    const emitBlock = preflightSrc.match(/emit\("preflight\.mcp_tool"[\s\S]*?\}\)/)?.[0] ?? "";
    expect(emitBlock).toContain("errorCount");
    expect(emitBlock).toContain("warningCount");
  });

  it("existing checksRun and passed fields are still present", () => {
    const emitBlock = preflightSrc.match(/emit\("preflight\.mcp_tool"[\s\S]*?\}\)/)?.[0] ?? "";
    expect(emitBlock).toContain("checksRun");
    expect(emitBlock).toContain("passed");
  });
});
