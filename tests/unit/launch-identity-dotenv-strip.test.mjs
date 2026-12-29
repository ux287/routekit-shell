// CREATE FILE: tests/unit/launch-identity-dotenv-strip.test.mjs
/**
 * backlog.fix.lane-and-lease-identity-not-from-project-env: witness for the launch identity strip in
 * bin/mcp-rks.mjs and the launch-only strip in bin/plan-worker.mjs.
 *
 * Each bin is COPIED into a temp install tree (<tmp>/install/packages/mcp-rks/bin/), so the file each
 * bin loads as the rks repo-root .env is <tmp>/install/.env, written by the test. The real repo-root
 * .env is never read. <tmp>/install/packages/mcp-rks/src links to the real src directory and
 * <tmp>/install/packages/mcp-rks/node_modules links to the real node_modules directory that holds
 * dotenv. A preload passed with --import records the watched keys of the child's process.env on exit
 * into a JSON file. bin/mcp-rks.mjs runs with --version, which exits after the strip; bin/plan-worker.mjs
 * runs with no params file, which exits after the strip. Every spawn has a timeout and a temp HOME,
 * USERPROFILE and XDG_CONFIG_HOME applied after the process.env spread.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { envLane } from "../../packages/mcp-rks/src/shared/lane-policy.mjs";
import { resolveAttribution } from "../../packages/mcp-rks/src/shared/project-lease.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const realPkg = path.join(repoRoot, "packages", "mcp-rks");
const IDENTITY = ["RKS_VIA", "RKS_VIA_DEFAULT", "RKS_DISPATCH_RUN_ID", "RKS_ACTOR"];
const BYPASS = ["RKS_SKIP_PREFLIGHT", "RKS_TEST_MODE", "NODE_ENV"];
const LAUNCH_ONLY = [...BYPASS, ...IDENTITY];
const OTHER = ["RKS_QA_SENTINEL", "ROUTEKIT_NOTES_DIR"];
const PROBE_KEYS = [...LAUNCH_ONLY, ...OTHER];
const SCRUBBED = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "ROUTEKIT_LLM_PROVIDER",
  "RKS_PROJECT_ROOT",
  "ROUTEKIT_PROJECT_ID",
  "ROUTEKIT_PROJECT_ROOT",
  "CLAUDE_PROJECT_DIR",
  "DENDRON_VAULT_PATH",
];
const SPAWN_TIMEOUT_MS = 15_000;
const IDENTITY_MSG = "loaded from .env: lane, lease and actor identity variables are not taken from .env files";
const BYPASS_MSG = "loaded from .env: token-gate bypass variables are not taken from .env files";
// backlog.fix.skip-preflight-bypass-wording: RKS_SKIP_PREFLIGHT's removal line carries its own reason.
const SKIP_PREFLIGHT_MSG = "loaded from .env: RKS_SKIP_PREFLIGHT no longer bypasses any check and is not taken from .env files";
const WORKER_MSG = "loaded from .env: launcher-set variables are not taken from .env files";
// Valid lane names, so a value that leaked would change the resolved lane.
const LANE_VALUES = {
  RKS_VIA: "remote",
  RKS_VIA_DEFAULT: "call",
  RKS_DISPATCH_RUN_ID: "qa-dotenv-run-7f3a",
  RKS_ACTOR: "qa-dotenv-actor-7f3a",
};
// Distinctive values, so a value printed anywhere in stderr is found by substring.
const DISTINCT_VALUES = {
  RKS_SKIP_PREFLIGHT: "qa-dotenv-skip-7f3a",
  RKS_TEST_MODE: "qa-dotenv-test-mode-7f3a",
  NODE_ENV: "qa-dotenv-node-env-7f3a",
  RKS_VIA: "qa-dotenv-via-7f3a",
  RKS_VIA_DEFAULT: "qa-dotenv-via-default-7f3a",
  RKS_DISPATCH_RUN_ID: "qa-dotenv-run-id-7f3a",
  RKS_ACTOR: "qa-dotenv-actor-id-7f3a",
};
const ALL_IDENTITY_NULL = { RKS_VIA: null, RKS_VIA_DEFAULT: null, RKS_DISPATCH_RUN_ID: null, RKS_ACTOR: null };

let tmp;
let install;
let project;
let home;
let probe;
let probeOut;

function nodeModulesHoldingDotenv() {
  // Node's lookup for the bare specifier dotenv from packages/mcp-rks, walked on disk: the nearest
  // ancestor node_modules holding dotenv, with symlinks resolved as require.resolve resolves them.
  let entry = null;
  for (let dir = realPkg; entry === null; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "dotenv");
    if (fs.existsSync(path.join(candidate, "package.json"))) entry = fs.realpathSync(candidate);
    else if (path.dirname(dir) === dir) throw new Error(`dotenv is not installed in any node_modules above ${realPkg}`);
  }
  const marker = `${path.sep}node_modules${path.sep}`;
  return entry.slice(0, entry.lastIndexOf(marker) + marker.length - 1);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "launch-identity-strip-"));
  install = path.join(tmp, "install");
  project = path.join(tmp, "project");
  home = path.join(tmp, "home");
  const probeDir = path.join(tmp, "probe");
  const installBin = path.join(install, "packages", "mcp-rks", "bin");
  fs.mkdirSync(installBin, { recursive: true });
  fs.mkdirSync(path.join(project, ".routekit", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(home, ".config"), { recursive: true });
  fs.mkdirSync(probeDir, { recursive: true });
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(path.join(realPkg, "src"), path.join(install, "packages", "mcp-rks", "src"), linkType);
  fs.symlinkSync(nodeModulesHoldingDotenv(), path.join(install, "packages", "mcp-rks", "node_modules"), linkType);
  fs.copyFileSync(path.join(realPkg, "bin", "mcp-rks.mjs"), path.join(installBin, "mcp-rks.mjs"));
  fs.copyFileSync(path.join(realPkg, "bin", "plan-worker.mjs"), path.join(installBin, "plan-worker.mjs"));
  probeOut = path.join(probeDir, "env.json");
  probe = path.join(probeDir, "env-probe.mjs");
  fs.writeFileSync(
    probe,
    [
      'import fs from "node:fs";',
      `const KEYS = ${JSON.stringify(PROBE_KEYS)};`,
      `const OUT = ${JSON.stringify(probeOut)};`,
      'process.on("exit", () => {',
      "  const snap = {};",
      "  for (const k of KEYS) snap[k] = process.env[k] === undefined ? null : process.env[k];",
      "  fs.writeFileSync(OUT, JSON.stringify(snap));",
      "});",
      "",
    ].join("\n"),
  );
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function toEnvFile(values) {
  return `${Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
}

/** Spawn a copied bin with test-written .env files; returns stderr and the exit-time env snapshot. */
function run(binName, { projectEnv = "", installEnv = "", startEnv = {}, args = [] } = {}) {
  fs.writeFileSync(path.join(project, ".env"), projectEnv);
  fs.writeFileSync(path.join(install, ".env"), installEnv);
  fs.rmSync(probeOut, { force: true });
  const env = { ...process.env };
  for (const k of [...PROBE_KEYS, ...SCRUBBED]) delete env[k];
  Object.assign(env, {
    ROUTEKIT_PROJECT_ROOT: project,
    CLAUDE_PROJECT_DIR: project,
    ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub",
    ...startEnv,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
  });
  const bin = path.join(install, "packages", "mcp-rks", "bin", binName);
  const res = spawnSync(process.execPath, ["--import", pathToFileURL(probe).href, bin, ...args], {
    env,
    cwd: project,
    encoding: "utf8",
    input: "",
    timeout: SPAWN_TIMEOUT_MS,
  });
  const snapshot = fs.existsSync(probeOut) ? JSON.parse(fs.readFileSync(probeOut, "utf8")) : null;
  return { error: res.error, status: res.status, stderr: res.stderr || "", snapshot };
}

function preflightRemovals(stderr) {
  return stderr.split("\n").filter((l) => l.startsWith("[preflight] removed "));
}

/** [plan-worker] removed lines with the ISO timestamp prefix cut off. */
function workerRemovals(stderr) {
  const marker = "[plan-worker] removed ";
  return stderr
    .split("\n")
    .filter((l) => l.includes(marker))
    .map((l) => l.slice(l.indexOf(marker)));
}

function removedKey(line) {
  return line.split(" ")[2];
}

function asEnv(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([, v]) => v !== null));
}

function pick(values, keys) {
  return Object.fromEntries(keys.map((k) => [k, values[k]]));
}

function leakedValues(stderr, values) {
  return Object.values(values).filter((v) => stderr.includes(v));
}

/** resolveAttribution reads process.env; run it with the four identity keys set as in the snapshot. */
function attributionUnder(snapshot, input) {
  const saved = Object.fromEntries(IDENTITY.map((k) => [k, process.env[k]]));
  try {
    for (const k of IDENTITY) {
      if (snapshot[k] === null) delete process.env[k];
      else process.env[k] = snapshot[k];
    }
    return resolveAttribution(input);
  } finally {
    for (const k of IDENTITY) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe("bin/mcp-rks.mjs launch identity strip", () => {
  it("removes identity keys copied from the ROUTEKIT_PROJECT_ROOT .env so lane, runId and actor resolve as unset", () => {
    const r = run("mcp-rks.mjs", { projectEnv: toEnvFile(LANE_VALUES), installEnv: "", args: ["--version"] });
    expect(r.error).toBeUndefined();
    expect(r.snapshot, r.stderr).not.toBeNull();
    expect(pick(r.snapshot, IDENTITY)).toEqual(ALL_IDENTITY_NULL);
    expect(envLane(asEnv(r.snapshot))).toBe("mcp");
    const withInput = attributionUnder(r.snapshot, { actor: "qa-input-actor", clientName: "qa-client" });
    expect({ runId: withInput.runId, via: withInput.via, actor: withInput.actor }).toEqual({
      runId: null,
      via: "mcp",
      actor: "qa-input-actor",
    });
    expect(attributionUnder(r.snapshot, {}).actor).toBeNull();
  });

  it("removes identity keys copied from the install-root .env loaded second", () => {
    const r = run("mcp-rks.mjs", {
      projectEnv: "RKS_QA_SENTINEL=qa-sentinel-on\n",
      installEnv: toEnvFile(LANE_VALUES),
      args: ["--version"],
    });
    expect(r.snapshot, r.stderr).not.toBeNull();
    expect(pick(r.snapshot, IDENTITY)).toEqual(ALL_IDENTITY_NULL);
    expect(envLane(asEnv(r.snapshot))).toBe("mcp");
  });

  it("prints one name-only removal line per removed identity key and never a value", () => {
    const values = pick(DISTINCT_VALUES, IDENTITY);
    const r = run("mcp-rks.mjs", { projectEnv: toEnvFile(values), args: ["--version"] });
    const identityLines = preflightRemovals(r.stderr).filter((l) => l.endsWith(IDENTITY_MSG));
    const expected = IDENTITY.map((k) => `[preflight] removed ${k} ${IDENTITY_MSG}`);
    expect([...identityLines].sort()).toEqual([...expected].sort());
    expect(identityLines).toHaveLength(4);
    expect(leakedValues(r.stderr, values)).toEqual([]);
  });

  it("keeps a routekit dispatch start environment over different .env values", () => {
    const start = { RKS_VIA: "dispatch", RKS_VIA_DEFAULT: "ide", RKS_DISPATCH_RUN_ID: "qa-start-run-1", RKS_ACTOR: "qa-start-actor" };
    const r = run("mcp-rks.mjs", {
      projectEnv: toEnvFile(LANE_VALUES),
      installEnv: toEnvFile(LANE_VALUES),
      startEnv: start,
      args: ["--version"],
    });
    expect(r.snapshot, r.stderr).not.toBeNull();
    expect(pick(r.snapshot, IDENTITY)).toEqual(start);
    expect(preflightRemovals(r.stderr).filter((l) => l.endsWith(IDENTITY_MSG))).toEqual([]);
    const attr = attributionUnder(r.snapshot, { actor: "qa-input-actor" });
    expect({ via: attr.via, runId: attr.runId, actor: attr.actor }).toEqual({
      via: "dispatch",
      runId: "qa-start-run-1",
      actor: "qa-start-actor",
    });
  });

  it("keeps RKS_VIA_DEFAULT=ide from the start environment so the lane is ide", () => {
    const r = run("mcp-rks.mjs", { projectEnv: "RKS_VIA_DEFAULT=call\n", startEnv: { RKS_VIA_DEFAULT: "ide" }, args: ["--version"] });
    expect(r.snapshot, r.stderr).not.toBeNull();
    expect(r.snapshot.RKS_VIA_DEFAULT).toBe("ide");
    expect(envLane(asEnv(r.snapshot))).toBe("ide");
  });

  it("keeps the bypass strip and its message and still loads other .env keys", () => {
    const projectEnv = toEnvFile({
      ...pick(DISTINCT_VALUES, BYPASS),
      RKS_ACTOR: DISTINCT_VALUES.RKS_ACTOR,
      RKS_QA_SENTINEL: "qa-sentinel-on",
      ROUTEKIT_NOTES_DIR: "qa-notes-dir",
    });
    const r = run("mcp-rks.mjs", { projectEnv, args: ["--version"] });
    expect(r.snapshot, r.stderr).not.toBeNull();
    const bypassLines = preflightRemovals(r.stderr).filter((l) => l.endsWith(BYPASS_MSG) || l.endsWith(SKIP_PREFLIGHT_MSG));
    const expectedBypass = BYPASS.map((k) => `[preflight] removed ${k} ${k === "RKS_SKIP_PREFLIGHT" ? SKIP_PREFLIGHT_MSG : BYPASS_MSG}`);
    expect([...bypassLines].sort()).toEqual([...expectedBypass].sort());
    expect(bypassLines).toHaveLength(3);
    expect(bypassLines).toContain(
      "[preflight] removed RKS_SKIP_PREFLIGHT loaded from .env: RKS_SKIP_PREFLIGHT no longer bypasses any check and is not taken from .env files",
    );
    expect(bypassLines.filter((l) => l.endsWith(BYPASS_MSG)).map(removedKey).sort()).toEqual(["NODE_ENV", "RKS_TEST_MODE"]);
    expect(pick(r.snapshot, [...BYPASS, "RKS_ACTOR"])).toEqual({
      RKS_SKIP_PREFLIGHT: null,
      RKS_TEST_MODE: null,
      NODE_ENV: null,
      RKS_ACTOR: null,
    });
    expect(pick(r.snapshot, OTHER)).toEqual({ RKS_QA_SENTINEL: "qa-sentinel-on", ROUTEKIT_NOTES_DIR: "qa-notes-dir" });
  });
});

describe("bin/plan-worker.mjs launch-only strip", () => {
  it("removes launcher-only keys copied from the install-root .env with one name-only line per key", () => {
    const r = run("plan-worker.mjs", { installEnv: toEnvFile(DISTINCT_VALUES) });
    expect(r.error).toBeUndefined();
    expect(r.snapshot, r.stderr).not.toBeNull();
    expect(pick(r.snapshot, [...IDENTITY, "RKS_TEST_MODE", "NODE_ENV"])).toEqual({
      ...ALL_IDENTITY_NULL,
      RKS_TEST_MODE: null,
      NODE_ENV: null,
    });
    // AC6: RKS_SKIP_PREFLIGHT is removed with its own line. backlog.fix.preflight-no-env-bypass: the
    // worker no longer sets it, so it stays unset.
    expect(r.snapshot.RKS_SKIP_PREFLIGHT).toBeNull();
    const lines = workerRemovals(r.stderr);
    const expectedWorker = LAUNCH_ONLY.map((k) => `[plan-worker] removed ${k} ${WORKER_MSG}`);
    expect([...lines].sort()).toEqual([...expectedWorker].sort());
    expect(lines).toHaveLength(7);
    expect(leakedValues(r.stderr, DISTINCT_VALUES)).toEqual([]);
  });

  it("keeps start environment values over different .env values", () => {
    const start = {
      RKS_VIA: "dispatch",
      RKS_VIA_DEFAULT: "ide",
      RKS_DISPATCH_RUN_ID: "qa-start-run-1",
      RKS_ACTOR: "qa-start-actor",
      RKS_TEST_MODE: "qa-start-test-mode",
      NODE_ENV: "qa-start-node-env",
    };
    const r = run("plan-worker.mjs", { installEnv: toEnvFile(pick(DISTINCT_VALUES, Object.keys(start))), startEnv: start });
    expect(r.snapshot, r.stderr).not.toBeNull();
    expect(pick(r.snapshot, Object.keys(start))).toEqual(start);
    expect(workerRemovals(r.stderr)).toEqual([]);
    // AC7: a start-environment RKS_SKIP_PREFLIGHT gets no removal line. backlog.fix.preflight-no-env-bypass:
    // the worker no longer sets it, so it keeps the start value, not the .env value.
    const withSkipStart = run("plan-worker.mjs", {
      installEnv: toEnvFile(pick(DISTINCT_VALUES, [...Object.keys(start), "RKS_SKIP_PREFLIGHT"])),
      startEnv: { ...start, RKS_SKIP_PREFLIGHT: "qa-start-skip" },
    });
    expect(withSkipStart.snapshot, withSkipStart.stderr).not.toBeNull();
    expect(pick(withSkipStart.snapshot, Object.keys(start))).toEqual(start);
    expect(withSkipStart.snapshot.RKS_SKIP_PREFLIGHT).toBe("qa-start-skip");
    expect(workerRemovals(withSkipStart.stderr)).toEqual([]);
    expect(withSkipStart.stderr.includes("removed RKS_SKIP_PREFLIGHT")).toBe(false);
  });

  it("ends start-up with RKS_SKIP_PREFLIGHT unset and still loads other .env keys", () => {
    // backlog.fix.preflight-no-env-bypass: the worker no longer sets RKS_SKIP_PREFLIGHT.
    const withSkip = run("plan-worker.mjs", {
      installEnv: toEnvFile({ RKS_SKIP_PREFLIGHT: DISTINCT_VALUES.RKS_SKIP_PREFLIGHT, RKS_QA_SENTINEL: "qa-sentinel-on" }),
    });
    expect(withSkip.snapshot, withSkip.stderr).not.toBeNull();
    expect(withSkip.snapshot.RKS_SKIP_PREFLIGHT).toBeNull();
    expect(withSkip.snapshot.RKS_QA_SENTINEL).toBe("qa-sentinel-on");
    const withoutSkip = run("plan-worker.mjs", { installEnv: "RKS_QA_SENTINEL=qa-sentinel-on\n" });
    expect(withoutSkip.snapshot, withoutSkip.stderr).not.toBeNull();
    expect(withoutSkip.snapshot.RKS_SKIP_PREFLIGHT).toBeNull();
  });

  it("passes checkRepoState: false to runPlanTool and never assigns RKS_SKIP_PREFLIGHT", () => {
    const src = fs.readFileSync(path.join(realPkg, "bin", "plan-worker.mjs"), "utf8");
    expect(src).toContain("runPlanTool(params.input, { checkRepoState: false })");
    expect(src).not.toContain("runPlanTool(params.input);");
    expect(src).not.toMatch(/process\.env\.RKS_SKIP_PREFLIGHT\s*=/);
  });
});

describe("both bins", () => {
  it("remove the same seven launcher-only keys from a .env that holds all of them", () => {
    const server = run("mcp-rks.mjs", { projectEnv: toEnvFile(DISTINCT_VALUES), args: ["--version"] });
    const worker = run("plan-worker.mjs", { installEnv: toEnvFile(DISTINCT_VALUES) });
    const serverKeys = preflightRemovals(server.stderr).map(removedKey).sort();
    const workerKeys = workerRemovals(worker.stderr).map(removedKey).sort();
    expect(serverKeys).toEqual(workerKeys);
    expect(serverKeys).toEqual([...LAUNCH_ONLY].sort());
  });
});

describe("nodeModulesHoldingDotenv", () => {
  it("returns the node_modules directory holding the dotenv package Node resolves from packages/mcp-rks, with symlinks resolved", () => {
    const dir = nodeModulesHoldingDotenv();
    const ancestors = [];
    for (let d = realPkg; ; d = path.dirname(d)) {
      ancestors.push(d);
      if (path.dirname(d) === d) break;
    }
    const holders = ancestors.filter((d) => fs.existsSync(path.join(d, "node_modules", "dotenv", "package.json")));
    expect(holders.length).toBeGreaterThan(0);
    const nearest = fs.realpathSync(path.join(holders[0], "node_modules", "dotenv"));
    expect(path.join(dir, "dotenv")).toBe(nearest);
    expect(path.basename(dir)).toBe("node_modules");
    expect(fs.realpathSync(dir)).toBe(dir);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "dotenv", "package.json"), "utf8")).name).toBe("dotenv");
  });

  it("the test file holds no CommonJS require factory from node:module", () => {
    const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    expect(src.includes("create" + "Require")).toBe(false);
  });
});
