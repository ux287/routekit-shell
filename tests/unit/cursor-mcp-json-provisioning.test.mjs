/**
 * backlog.feat.cursor-mcp-json-provisioning — .cursor/mcp.json provisioning by attach and upgrade.
 *
 * Temp dirs only. attachProject runs for real (real git) under an isolated git env restored in
 * afterEach, with a TEMP shellRoot and an install stub (pattern:
 * tests/unit/test-runner-detection-attach-wiring.test.mjs). upgradeProject runs with
 * opts.noCommit and stubbed side-effect primitives. Every spawn in this file passes an explicit
 * timeout, and every real attach test has a per-test timeout.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  CURSOR_MCP_REL,
  buildCursorRksServer,
  ensureCursorMcpJson,
} from "../../packages/cli/src/project/cursor-mcp.mjs";
import { repinMcpServer, shellMcpBinary } from "../../packages/cli/src/project/repin-mcp.mjs";
import { attachProject } from "../../packages/cli/src/project/bootstrap.mjs";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";
import {
  CONTENT_ONLY_RUNTIME_PATHS,
  matchesContentOnlyEntry,
} from "../../packages/cli/src/project/content-only.mjs";

const GIT_TIMEOUT = 15_000;
const TEST_TIMEOUT = 60_000;
const REPO = path.resolve(import.meta.dirname, "../..");
const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const tmps = [];
let savedEnv;

function mkTmp(name) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  tmps.push(d);
  return d;
}
function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
const cursorPath = (root) => path.join(root, ".cursor", "mcp.json");
const readCursor = (root) => JSON.parse(fs.readFileSync(cursorPath(root), "utf8"));
const expectedRks = (projectRoot, projectId, shellRoot) => ({
  command: "node",
  args: [shellMcpBinary(shellRoot)],
  env: { ROUTEKIT_PROJECT_ID: projectId, ROUTEKIT_PROJECT_ROOT: path.resolve(projectRoot), RKS_VIA_DEFAULT: "ide" },
});

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = mkTmp("rks-cmj-home-");
  Object.assign(process.env, {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CEILING_DIRECTORIES: [os.tmpdir(), fs.realpathSync(os.tmpdir())].join(path.delimiter),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("ensureCursorMcpJson", () => {
  it("writes .cursor/mcp.json with the rks entry in an empty project and returns written", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    expect(r.status).toBe("written");
    expect(CURSOR_MCP_REL).toBe(path.join(".cursor", "mcp.json"));
    expect(readCursor(root).mcpServers.rks).toEqual(expectedRks(root, "demo", shell));
    expect(buildCursorRksServer({ projectRoot: root, projectId: "demo", shellRoot: shell })).toEqual(expectedRks(root, "demo", shell));
  });

  it("writes absolute args[0] and ROUTEKIT_PROJECT_ROOT with no ${ and no leading ~", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    const { args, env } = readCursor(root).mcpServers.rks;
    const values = [args[0], env.ROUTEKIT_PROJECT_ROOT];
    expect(values.map((v) => path.isAbsolute(v))).toEqual([true, true]);
    expect(values.filter((v) => v.includes("${") || v.startsWith("~"))).toEqual([]);
  });

  it("merges the rks entry into an existing file and preserves other servers and keys", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    write(root, ".cursor/mcp.json", JSON.stringify({ mcpServers: { other: { command: "x" } }, extra: 1 }, null, 2) + "\n");
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    expect(r.status).toBe("merged");
    const cfg = readCursor(root);
    expect(cfg.mcpServers.rks).toEqual(expectedRks(root, "demo", shell));
    expect(cfg.mcpServers.other).toEqual({ command: "x" });
    expect(cfg.extra).toBe(1);
  });

  it("returns present and leaves the file unchanged when an rks entry exists", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    const body = JSON.stringify({ mcpServers: { rks: { command: "custom" } } }) + "\n";
    write(root, ".cursor/mcp.json", body);
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    expect(r.status).toBe("present");
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe(body);
  });

  it("returns unparseable and leaves the file unchanged for non-JSON content", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    write(root, ".cursor/mcp.json", "not json");
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    expect(r.status).toBe("unparseable");
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe("not json");
  });

  it("returns unparseable and leaves the file unchanged for a JSON array", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    write(root, ".cursor/mcp.json", "[]");
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    expect(r.status).toBe("unparseable");
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe("[]");
  });

  // backlog.fix.cursor-mcp-json-mcpservers-shape-guard
  const listAll = (dir) =>
    fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)))
      .sort();
  const refusesShape = (mcpServers) => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    const body = JSON.stringify({ mcpServers, extra: 1 }, null, 2) + "\n";
    write(root, ".cursor/mcp.json", body);
    const before = listAll(root);
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    return { r, unchanged: fs.readFileSync(cursorPath(root), "utf8") === body, sameFiles: JSON.stringify(listAll(root)) === JSON.stringify(before) };
  };

  it("returns unparseable and writes nothing when mcpServers is a string", () => {
    const { r, unchanged, sameFiles } = refusesShape("not-an-object");
    expect(r.status).toBe("unparseable");
    expect(unchanged).toBe(true);
    expect(sameFiles).toBe(true);
  });

  it("returns unparseable and writes nothing when mcpServers is an array", () => {
    const { r, unchanged, sameFiles } = refusesShape([{ command: "x" }]);
    expect(r.status).toBe("unparseable");
    expect(unchanged).toBe(true);
    expect(sameFiles).toBe(true);
  });

  it("returns unparseable and leaves the file unchanged when mcpServers is a number", () => {
    const results = [refusesShape(42), refusesShape(0)];
    expect(results.map((x) => [x.r.status, x.unchanged])).toEqual([["unparseable", true], ["unparseable", true]]);
  });

  it("returns unparseable and leaves the file unchanged when mcpServers is a boolean", () => {
    const results = [refusesShape(true), refusesShape(false), refusesShape("")];
    expect(results.map((x) => [x.r.status, x.unchanged])).toEqual([
      ["unparseable", true], ["unparseable", true], ["unparseable", true],
    ]);
  });

  it("merges the rks entry when the mcpServers key is absent and preserves other keys", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    write(root, ".cursor/mcp.json", JSON.stringify({ extra: 1 }) + "\n");
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    expect(r.status).toBe("merged");
    const cfg = readCursor(root);
    expect(cfg.mcpServers.rks).toEqual(expectedRks(root, "demo", shell));
    expect(cfg.extra).toBe(1);
  });

  it("merges the rks entry when mcpServers is null and preserves other keys", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    write(root, ".cursor/mcp.json", JSON.stringify({ mcpServers: null, extra: 1 }) + "\n");
    const r = ensureCursorMcpJson({ projectRoot: root, projectId: "demo", shellRoot: shell });
    expect(r.status).toBe("merged");
    const cfg = readCursor(root);
    expect(cfg.mcpServers).toEqual({ rks: expectedRks(root, "demo", shell) });
    expect(cfg.extra).toBe(1);
  });
});

describe("repinMcpServer mcpRel", () => {
  const OLD = "/old/shell/packages/mcp-rks/bin/mcp-rks.mjs";
  const STALE = "/nonexistent/rks-cmj-stale-root";
  const seed = (root) => {
    const cfg = { mcpServers: { rks: { command: "node", args: [OLD], env: { ROUTEKIT_PROJECT_ID: "demo", ROUTEKIT_PROJECT_ROOT: STALE } } } };
    write(root, ".mcp.json", JSON.stringify(cfg, null, 2) + "\n");
    write(root, ".cursor/mcp.json", JSON.stringify(cfg, null, 2) + "\n");
  };

  it("with mcpRel .cursor/mcp.json repins args[0], rewrites the stale env root, adds RKS_VIA_DEFAULT and leaves .mcp.json untouched", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    seed(root);
    const mcpBefore = fs.readFileSync(path.join(root, ".mcp.json"), "utf8");
    const r = repinMcpServer({ projectRoot: root, shellRoot: shell, mcpRel: ".cursor/mcp.json" });
    expect(r.changed).toBe(true);
    const rks = readCursor(root).mcpServers.rks;
    expect(rks.args[0]).toBe(shellMcpBinary(shell));
    expect(rks.env.ROUTEKIT_PROJECT_ROOT).toBe(root);
    expect(rks.env.RKS_VIA_DEFAULT).toBe("ide");
    expect(fs.readFileSync(path.join(root, ".mcp.json"), "utf8")).toBe(mcpBefore);
  });

  it("without mcpRel reads and writes .mcp.json only", () => {
    const root = mkTmp("rks-cmj-child-");
    const shell = mkTmp("rks-cmj-shell-");
    seed(root);
    const cursorBefore = fs.readFileSync(cursorPath(root), "utf8");
    const r = repinMcpServer({ projectRoot: root, shellRoot: shell });
    expect(r.changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8")).mcpServers.rks.args[0]).toBe(shellMcpBinary(shell));
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe(cursorBefore);
  });
});

/** Temp shellRoot holding what attachProject reads (same set as test-runner-detection-attach-wiring). */
function makeAttachShellRoot() {
  const root = mkTmp("rks-cmj-ashell-");
  for (const rel of ["templates/base", "templates/generic", ".rks/prompts", ".rks/project.json",
    ".claude/skills", ".claude/agents", ".routekit/hooks-manifest.json", ".routekit/skills-manifest.json",
    "scripts/vitest-runner.mjs", "scripts/lib/spawn-managed.mjs", "scripts/mcp/codex-shim.sh",
    "packages/hooks", "package.json"]) {
    const src = path.join(REPO, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(root, rel), { recursive: true });
  }
  return root;
}
async function attach(projectRoot, shellRoot) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  return attachProject({ shellRoot, projectRoot, projectId: "cmj-attach", installDependencies: async () => ({ ran: false }) });
}

describe("attachProject provisions .cursor/hooks.json", () => {
  it("a fresh attach writes .cursor/hooks.json whose beforeMCPExecution entries are failClosed rks adapter entries", async () => {
    const root = mkTmp("rks-cmj-attach-");
    await attach(root, makeAttachShellRoot());
    const written = JSON.parse(fs.readFileSync(path.join(root, ".cursor", "hooks.json"), "utf8"));
    const entries = written.hooks.beforeMCPExecution;
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.failClosed).toBe(true);
      expect(e.command).toContain(".routekit/hooks/lib/cursor-hook-adapter.mjs --server rks");
    }
  }, TEST_TIMEOUT);

  it("an unparseable .cursor/hooks.json is left unchanged by attach and reported as a printed warning", async () => {
    const root = mkTmp("rks-cmj-attach-");
    write(root, ".cursor/hooks.json", "not json");
    const res = await attach(root, makeAttachShellRoot());
    expect(res.cursorHooks.status).toBe("invalid");
    expect(fs.readFileSync(path.join(root, ".cursor", "hooks.json"), "utf8")).toBe("not json");
    expect(res.cursorHooksWarning).toEqual(expect.stringContaining(".cursor/hooks.json"));
    const printed = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(printed.filter((l) => l === `[rks.attach] ${res.cursorHooksWarning}`)).toHaveLength(1);
  }, TEST_TIMEOUT);
});

describe("attachProject provisions .cursor/mcp.json", () => {
  it("a fresh project gets .cursor/mcp.json with the rks entry and cursorMcpJson.status written", async () => {
    const root = mkTmp("rks-cmj-attach-");
    const shell = makeAttachShellRoot();
    const res = await attach(root, shell);
    expect(res.cursorMcpJson.status).toBe("written");
    expect(readCursor(root).mcpServers.rks).toEqual(expectedRks(root, "cmj-attach", shell));
  }, TEST_TIMEOUT);

  it("an existing .cursor/mcp.json with an rks entry is left unchanged by attach", async () => {
    const root = mkTmp("rks-cmj-attach-");
    const body = JSON.stringify({ mcpServers: { rks: { command: "custom" } } }) + "\n";
    write(root, ".cursor/mcp.json", body);
    const res = await attach(root, makeAttachShellRoot());
    expect(res.cursorMcpJson.status).toBe("present");
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe(body);
  }, TEST_TIMEOUT);

  it("an unparseable .cursor/mcp.json is left unchanged by attach and reported as a printed warning", async () => {
    const root = mkTmp("rks-cmj-attach-");
    write(root, ".cursor/mcp.json", "not json");
    const res = await attach(root, makeAttachShellRoot());
    expect(res.cursorMcpJson.status).toBe("unparseable");
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe("not json");
    expect(res.cursorMcpJsonWarning).toEqual(expect.stringContaining(".cursor/mcp.json"));
    const printed = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(printed.filter((l) => l === `[rks.attach] ${res.cursorMcpJsonWarning}`)).toHaveLength(1);
  }, TEST_TIMEOUT);

  it("a .cursor/mcp.json with a non-object mcpServers is left unchanged by attach and the warning names mcpServers", async () => {
    const root = mkTmp("rks-cmj-attach-");
    const body = JSON.stringify({ mcpServers: "nope" }) + "\n";
    write(root, ".cursor/mcp.json", body);
    const res = await attach(root, makeAttachShellRoot());
    expect(res.cursorMcpJson.status).toBe("unparseable");
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe(body);
    for (const s of [".cursor/mcp.json", "JSON object", "mcpServers"]) expect(res.cursorMcpJsonWarning).toContain(s);
  }, TEST_TIMEOUT);
});

describe("upgradeProject provisions .cursor/mcp.json", () => {
  const RKS_OLD = { command: "node", args: ["/other/shell/packages/mcp-rks/bin/mcp-rks.mjs"], env: { ROUTEKIT_PROJECT_ID: "calc", RKS_VIA_DEFAULT: "ide" } };
  function setupChild() {
    const root = mkTmp("rks-cmj-uchild-");
    const shell = mkTmp("rks-cmj-ushell-");
    write(root, ".rks/project.json", JSON.stringify({ id: "calc", rksVersion: "0.20.18" }, null, 2));
    write(root, ".mcp.json", JSON.stringify({ mcpServers: { rks: { ...RKS_OLD, env: { ...RKS_OLD.env, ROUTEKIT_PROJECT_ROOT: root } } } }, null, 2) + "\n");
    write(root, ".claude/settings.json", JSON.stringify({ hooks: {} }));
    write(shell, ".routekit/hooks-manifest.json", "{}");
    return { root, shell };
  }
  const deps = () => ({
    readRksVersion: () => "0.20.19",
    syncProject: () => [],
    migrateChildSettingsHookPaths: () => false,
    ensureHookRegistration: () => ({ changed: false }),
    mergeRksPermissionAllow: () => ({ changed: false, reason: "unchanged", added: [], addedAsk: [] }),
    migrateConfig: () => ({ ok: true, applied: [], noOp: true }),
    seedVitestFiles: () => ({ created: [], templateMissing: [] }),
    installProvenanceWorkflow: () => ({ written: [], skipped: [] }),
    armSecretScan: () => ({ armed: false, reason: "test" }),
    now: () => "TS",
  });
  const run = (root, shell, opts = { noCommit: true }) =>
    upgradeProject({ projectRoot: root, projectId: "calc", shellRoot: shell, opts }, deps());

  it("a child with .mcp.json and no .cursor/mcp.json gets the file and a written reconciled entry", () => {
    const { root, shell } = setupChild();
    const r = run(root, shell);
    expect(r.ok).toBe(true);
    expect(readCursor(root).mcpServers.rks).toEqual(expectedRks(root, "calc", shell));
    expect(r.reconciled).toContain(".cursor/mcp.json (rks server written)");
  });

  it("a .cursor/mcp.json rks entry pinned to a different shell is repinned and reported", () => {
    const { root, shell } = setupChild();
    write(root, ".cursor/mcp.json", JSON.stringify({ mcpServers: { rks: { ...RKS_OLD, env: { ...RKS_OLD.env, ROUTEKIT_PROJECT_ROOT: root } } } }, null, 2) + "\n");
    const r = run(root, shell);
    expect(readCursor(root).mcpServers.rks.args[0]).toBe(shellMcpBinary(shell));
    expect(r.reconciled).toContain(".cursor/mcp.json (repinned)");
  });

  it("an unparseable .cursor/mcp.json is not written and a warning names it", () => {
    const { root, shell } = setupChild();
    write(root, ".cursor/mcp.json", "not json");
    const r = run(root, shell);
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe("not json");
    expect(r.warnings.some((w) => w.includes(".cursor/mcp.json"))).toBe(true);
  });

  it("a .cursor/mcp.json with a non-object mcpServers is not written and the warning names mcpServers", () => {
    const { root, shell } = setupChild();
    const body = JSON.stringify({ mcpServers: ["x"] }) + "\n";
    write(root, ".cursor/mcp.json", body);
    const r = run(root, shell);
    expect(fs.readFileSync(cursorPath(root), "utf8")).toBe(body);
    const w = r.warnings.filter((x) => x.includes(".cursor/mcp.json"));
    expect(w.filter((x) => x.includes("JSON object") && x.includes("mcpServers"))).toHaveLength(1);
  });

  it("a .cursor/mcp.json with a non-object mcpServers is not repinned", () => {
    const { root, shell } = setupChild();
    write(root, ".cursor/mcp.json", JSON.stringify({ mcpServers: 7 }) + "\n");
    const calls = [];
    const r = upgradeProject(
      { projectRoot: root, projectId: "calc", shellRoot: shell, opts: { noCommit: true } },
      { ...deps(), repinMcpServer: (a) => { calls.push(a); return { ok: true, changed: false }; } },
    );
    expect(calls.filter((a) => a.mcpRel === ".cursor/mcp.json" || a.mcpRel === path.join(".cursor", "mcp.json"))).toEqual([]);
    expect(r.reconciled).not.toContain(".cursor/mcp.json (repinned)");
  });

  it("upgrade.mjs carries the Cursor-only independence comment citing its story", () => {
    const src = fs.readFileSync(path.join(REPO, "packages/cli/src/project/upgrade.mjs"), "utf8");
    expect(src).toContain("backlog.feat.upgrade-cursor-mcp-json-gate-on-mcp-json");
    expect(src).toMatch(/deliberately independent of the\s*\/\/\s*\.mcp\.json repin/);
    expect(src).toMatch(/Cursor-only child/);
  });

  it("a Cursor-only child with no .mcp.json gets .cursor/mcp.json and a written reconciled entry", () => {
    const { root, shell } = setupChild();
    fs.rmSync(path.join(root, ".mcp.json"));
    const r = run(root, shell);
    expect(fs.existsSync(path.join(root, ".mcp.json"))).toBe(false);
    expect(readCursor(root).mcpServers.rks).toEqual(expectedRks(root, "calc", shell));
    expect(r.reconciled).toContain(".cursor/mcp.json (rks server written)");
  });

  it("a Cursor-only child with no .mcp.json reports repin-mcp skipped and still gets .cursor/mcp.json", () => {
    const { root, shell } = setupChild();
    fs.rmSync(path.join(root, ".mcp.json"));
    const r = run(root, shell);
    expect(r.warnings.filter((w) => w.startsWith("repin-mcp skipped"))).toHaveLength(1);
    expect(fs.existsSync(cursorPath(root))).toBe(true);
    expect(readCursor(root).mcpServers.rks).toBeDefined();
  });

  it("an unparseable .cursor/hooks.json is not written and a warning names it", () => {
    const { root, shell } = setupChild();
    write(root, ".cursor/hooks.json", "not json");
    const r = run(root, shell);
    expect(fs.readFileSync(path.join(root, ".cursor", "hooks.json"), "utf8")).toBe("not json");
    expect(r.warnings.some((w) => w.includes(".cursor/hooks.json"))).toBe(true);
  });

  it("a dry run lists provision .cursor/hooks.json and writes no .cursor/hooks.json", () => {
    const { root, shell } = setupChild();
    const r = run(root, shell, { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.reconciled).toContain("provision .cursor/hooks.json");
    expect(fs.existsSync(path.join(root, ".cursor", "hooks.json"))).toBe(false);
  });

  it("a dry run lists provision .cursor/mcp.json and writes no .cursor/mcp.json", () => {
    const { root, shell } = setupChild();
    const r = run(root, shell, { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.reconciled).toContain("provision .cursor/mcp.json");
    expect(fs.existsSync(cursorPath(root))).toBe(false);
  });
});

describe("content-only exclusion of .cursor/mcp.json", () => {
  it("CONTENT_ONLY_RUNTIME_PATHS lists /.cursor/mcp.json and it matches .cursor/mcp.json", () => {
    expect(CONTENT_ONLY_RUNTIME_PATHS).toContain("/.cursor/mcp.json");
    expect(matchesContentOnlyEntry(".cursor/mcp.json", "/.cursor/mcp.json")).toBe(true);
  });
});

describe("subprocess timeout guard", () => {
  it("git spawned by this file runs with an explicit timeout", () => {
    const r = spawnSync("git", ["--version"], { encoding: "utf8", timeout: GIT_TIMEOUT });
    expect(r.status).toBe(0);
  });
});
