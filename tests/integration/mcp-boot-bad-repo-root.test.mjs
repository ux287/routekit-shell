/**
 * backlog.fix.rag-config-loader-lazy-repo-root-resolution — server boundary.
 *
 * Spawns `node packages/mcp-rks/src/server.mjs` with ROUTEKIT_REPO_ROOT set to a path that does
 * not contain packages/cli/src/rag/config.mjs, completes MCP initialize, calls one non-RAG tool,
 * and proves the child was still running after that call (it did not exit during startup).
 *
 *   npx vitest run --config vitest.config.mock.mjs tests/integration/mcp-boot-bad-repo-root.test.mjs
 *
 * Isolation follows tests/integration/mcp-boot-smoke.test.mjs: credentials and routing overrides
 * are dropped from the child env, embeddings are stubbed, HOME is a temp dir, and the project is a
 * fixture repo copy outside the repository.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getRepoCopy, disposeTemplates } from "../helpers/git-repo-template.mjs";

const SCRUBBED_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ROUTEKIT_LLM_PROVIDER", "BRAVE_SEARCH_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"];
const ROUTING_UNSET_KEYS = ["RKS_PROJECT_ROOT", "DENDRON_VAULT_PATH", "ROUTEKIT_NOTES_DIR"];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_PATH = path.join(REPO_ROOT, "packages/mcp-rks/src/server.mjs");
const FIXTURE_PROJECT_ID = "mcp-boot-bad-repo-root-fixture";
const NON_RAG_TOOL = "rks_guardrails_status";
const GUARD_MS = 120_000;
const TEST_TIMEOUT_MS = 180_000;

const tempDirs = [];
function makeTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    throw err;
  }
}

afterAll(() => {
  disposeTemplates();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("server.mjs boot with an invalid ROUTEKIT_REPO_ROOT (subprocess)", () => {
  it("starts, completes MCP initialize, answers a non-RAG tool call, and has not exited", async () => {
    const badRoot = makeTemp("rks-bad-repo-root-");
    expect(fs.existsSync(path.join(badRoot, "packages/cli/src/rag/config.mjs"))).toBe(false);

    const fixture = getRepoCopy("working-no-origin");
    const fixtureRoot = fixture.workDir;
    fs.mkdirSync(path.join(fixtureRoot, ".rks"), { recursive: true });
    fs.mkdirSync(path.join(fixtureRoot, "routekit"), { recursive: true });
    // backlog.fix.test-suite-takes-real-governor-tokens: the child runs with neither NODE_ENV=test nor
    // RKS_TEST_MODE=1, so the fixture carries an (empty, untracked) .routekit/hooks directory and the
    // server passes the boot hooks check on its own.
    fs.mkdirSync(path.join(fixtureRoot, ".routekit", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(fixtureRoot, ".rks", "project.json"),
      JSON.stringify({ id: FIXTURE_PROJECT_ID, root: fixtureRoot, kgFile: "routekit/kg.yaml" }, null, 2),
    );
    fs.writeFileSync(path.join(fixtureRoot, "routekit", "kg.yaml"), `project: ${FIXTURE_PROJECT_ID}\n`);

    const tempHome = makeTemp("rks-bad-repo-root-home-");
    const env = { ...process.env };
    // backlog.fix.test-suite-takes-real-governor-tokens: NODE_ENV and RKS_TEST_MODE are dropped, never pinned.
    for (const key of [...SCRUBBED_KEYS, ...ROUTING_UNSET_KEYS, "NODE_ENV", "RKS_TEST_MODE"]) delete env[key];
    Object.assign(env, {
      ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub",
      HOME: tempHome,
      GH_CONFIG_DIR: path.join(tempHome, ".config", "gh"),
      XDG_CONFIG_HOME: path.join(tempHome, ".config"),
      ROUTEKIT_PROJECT_ROOT: fixtureRoot,
      ROUTEKIT_PROJECT_ID: FIXTURE_PROJECT_ID,
      CLAUDE_PROJECT_DIR: fixtureRoot,
      ROUTEKIT_REPO_ROOT: badRoot,
    });
    expect(env.ROUTEKIT_REPO_ROOT).toBe(badRoot);
    for (const key of SCRUBBED_KEYS) expect(key in env).toBe(false);
    expect("NODE_ENV" in env).toBe(false);
    expect("RKS_TEST_MODE" in env).toBe(false);

    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER_PATH], env, cwd: fixtureRoot, stderr: "pipe" });
    const stderrChunks = [];
    transport.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));
    const client = new Client({ name: "mcp-boot-bad-repo-root", version: "1.0.0" }, { capabilities: {} });

    let pid = null;
    let guardFired = false;
    // Kill guard: bounds connect and the tool call. Cleared on completion.
    const guard = setTimeout(() => {
      guardFired = true;
      transport.close().catch(() => {});
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch { /* already gone */ }
      }
    }, GUARD_MS);

    try {
      await client.connect(transport);
      pid = transport.pid;
      expect(typeof pid).toBe("number");

      const result = await client.callTool({ name: NON_RAG_TOOL, arguments: { projectId: FIXTURE_PROJECT_ID } });
      const payload = JSON.parse(result.content[0].text);
      expect(payload.ok).toBe(true);

      expect(isAlive(pid), `server exited during startup; child stderr:\n${stderrChunks.join("")}`).toBe(true);
    } finally {
      clearTimeout(guard);
      await client.close().catch(() => {});
    }
    expect(guardFired, `kill guard fired; child stderr:\n${stderrChunks.join("")}`).toBe(false);
  }, TEST_TIMEOUT_MS);
});
