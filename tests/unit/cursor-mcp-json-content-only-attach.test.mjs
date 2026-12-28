import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { attachProject } from "../../packages/cli/src/project/bootstrap.mjs";

const GIT_TIMEOUT = 15_000;
const TEST_TIMEOUT = 60_000;
const REPO = path.resolve(import.meta.dirname, "../..");
const NOT_JSON = "not json";
const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const GIT_MAINTENANCE_OFF = "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n\tautoDetach = false\n";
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

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.error?.message}`);
  return r;
}

/** Temp shellRoot holding what attachProject reads (same set as cursor-mcp-json-provisioning). */
function makeAttachShellRoot() {
  const root = mkTmp("rks-cmj-co-shell-");
  for (const rel of ["templates/base", "templates/generic", ".rks/prompts", ".rks/project.json",
    ".claude/skills", ".claude/agents", ".routekit/hooks-manifest.json", ".routekit/skills-manifest.json",
    "scripts/vitest-runner.mjs", "scripts/lib/spawn-managed.mjs", "scripts/mcp/codex-shim.sh",
    "packages/hooks", "package.json"]) {
    const src = path.join(REPO, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(root, rel), { recursive: true });
  }
  return root;
}

/** A git client repository on `main` with one commit and an unparseable .cursor/mcp.json. */
function contentOnlyClient() {
  const root = mkTmp("rks-cmj-co-client-");
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  write(root, "README.md", "# client\n");
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-q", "-m", "client baseline"]);
  write(root, ".cursor/mcp.json", NOT_JSON);
  return root;
}

async function attachContentOnly(projectRoot) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  return attachProject({
    shellRoot: makeAttachShellRoot(),
    projectRoot,
    projectId: "cmj-co-attach",
    contentOnly: true,
    installDependencies: async () => ({ ran: false }),
  });
}

const printedWarnings = () => vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = mkTmp("rks-cmj-co-home-");
  const globalConfig = path.join(home, ".gitconfig");
  fs.writeFileSync(globalConfig, GIT_MAINTENANCE_OFF);
  Object.assign(process.env, {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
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

describe("content-only attach with an unparseable .cursor/hooks.json", () => {
  it("lists the cursorHooksWarning exactly once in contentOnly.warnings and leaves the file bytes unchanged", async () => {
    const root = contentOnlyClient();
    write(root, ".cursor/hooks.json", NOT_JSON);
    const res = await attachContentOnly(root);
    expect(res.cursorHooks.status).toBe("invalid");
    expect(fs.readFileSync(path.join(root, ".cursor", "hooks.json"), "utf8")).toBe(NOT_JSON);
    expect(res.cursorHooksWarning).toEqual(expect.stringContaining(".cursor/hooks.json"));
    expect(res.contentOnly.warnings.filter((w) => w === res.cursorHooksWarning)).toHaveLength(1);
  }, TEST_TIMEOUT);
});

describe("content-only attach with an unparseable .cursor/mcp.json", () => {
  it("reports cursorMcpJson status unparseable and leaves the file bytes unchanged", async () => {
    const root = contentOnlyClient();
    const res = await attachContentOnly(root);
    expect(res.cursorMcpJson.status).toBe("unparseable");
    expect(fs.readFileSync(path.join(root, ".cursor", "mcp.json"), "utf8")).toBe(NOT_JSON);
  }, TEST_TIMEOUT);

  it("lists the cursorMcpJsonWarning exactly once in contentOnly.warnings", async () => {
    const res = await attachContentOnly(contentOnlyClient());
    expect(typeof res.cursorMcpJsonWarning).toBe("string");
    expect(res.cursorMcpJsonWarning).toContain(".cursor/mcp.json");
    expect(Array.isArray(res.contentOnly?.warnings)).toBe(true);
    expect(res.contentOnly.warnings.filter((w) => w === res.cursorMcpJsonWarning)).toHaveLength(1);
  }, TEST_TIMEOUT);

  it("prints the cursorMcpJsonWarning to console.warn exactly once, with no duplicate", async () => {
    const res = await attachContentOnly(contentOnlyClient());
    expect(res.cursorMcpJsonWarning).toEqual(expect.stringContaining(".cursor/mcp.json"));
    const line = `[rks.attach] ${res.cursorMcpJsonWarning}`;
    expect(printedWarnings().filter((l) => l === line)).toHaveLength(1);
  }, TEST_TIMEOUT);
});
