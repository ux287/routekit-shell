/**
 * MCP Contract Test Harness
 *
 * Provides helpers for testing MCP tools through the real protocol path:
 *   MCP Client → stdio → MCP Server (server.mjs) → tool handler → response
 *
 * Uses ROUTEKIT_PROJECT_ROOT env var to point loadContext() at test fixtures.
 *
 * Tier-2 refactor (backlog.feat.test-suite-tier-2-unit-tier-bloat-audit):
 *   createTempFixture() now auto-registers cleanup with the active test
 *   lifecycle so callers cannot forget to call cleanupTempFixture(). The
 *   explicit cleanupTempFixture(dir) function still works (legacy callers
 *   are unchanged), but a new withTempFixture(fn) callback API is the
 *   preferred shape — it wraps create + cleanup in try/finally so leaks
 *   are impossible.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "fs";
import os from "os";
import path from "path";
import { execSync } from "child_process";
import { fileURLToPath } from "url";
import { after } from "node:test";
import { makeTempDirWithCleanup } from "../../../tests/_helpers/with-temp-dir.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "../src/server.mjs");
const FIXTURE_DIR = path.join(__dirname, "fixtures/test-project");

// Module-level registry of live fixtures. Each entry is { dir, cleanup }. A
// node:test `after` hook (registered eagerly at module load) performs a final
// safety-net sweep when the whole test file completes, cleaning any fixture
// whose owner forgot to call cleanupTempFixture explicitly.
//
// This is `after` (end-of-file), NOT `afterEach`: the contract spec creates
// suite-scoped fixtures in `before()` and releases them in the matching
// `after()`, so an afterEach sweep would delete an in-use fixture between tests
// in the same describe block (observed: "ROUTEKIT_PROJECT_ROOT non-existent
// path" → "Project not found"). Eager registration at module load (rather than
// lazily from inside a running test) keeps hook registration valid under the
// node:test runner, where hooks must attach during suite definition, not
// mid-test. The sweep early-returns when nothing is live.
const LIVE_FIXTURES = new Map();

// backlog.feat.mcp-contract-harness-temp-home: every process this harness spawns (the fixture git
// commit and the MCP server) runs against a per-use temp HOME under os.tmpdir(), never the real HOME.
// FIXTURE_HOMES maps a fixture dir to its temp HOME; CLIENT_HOMES maps a client transport to its temp
// HOME. Both are removed on cleanup, and the module-level sweep removes any that remain.
const FIXTURE_HOMES = new Map();
const CLIENT_HOMES = new Map();

// The HOME-family keys. The harness pins them itself; a caller may not set any of them.
const ISOLATION_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "USERPROFILE"];

function makeTempHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempHome(home) {
  if (!home) return;
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// The HOME-family values for a temp home. Applied after every other key, so nothing puts the real
// HOME back.
function isolationEnv(home) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

// Refuse, do not override: a caller env carrying any HOME-family key is a misuse, and it fails loudly
// before any process is spawned.
function assertNoIsolationKeys(env) {
  if (!env) return;
  for (const key of ISOLATION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      throw new Error(
        `mcp-contract-helpers: opts.env may not set ${key}; the harness pins the HOME family ` +
        `(${ISOLATION_KEYS.join(", ")}) to a per-use temp HOME.`
      );
    }
  }
}

/** The env for the fixture's git init/commit: identity keys, then the temp HOME family. */
export function buildFixtureGitEnv(home) {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@test.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@test.com",
    ...isolationEnv(home),
  };
}

/**
 * The test runner's env for a spawned MCP server, without an inherited NODE_ENV=test or
 * RKS_TEST_MODE=1 (backlog.fix.test-suite-takes-real-governor-tokens). Neither value is a way past the
 * token check or the boot hooks check; a spec that means to test the refusal passes it in opts.env.
 */
function inheritedServerEnv() {
  const inherited = { ...process.env };
  if (inherited.NODE_ENV === "test") delete inherited.NODE_ENV;
  if (inherited.RKS_TEST_MODE === "1") delete inherited.RKS_TEST_MODE;
  return inherited;
}

/**
 * The env for the spawned MCP server. Throws, naming the key, when `env` carries any HOME-family key;
 * the temp HOME family is applied after `env`.
 */
export function buildServerEnv({ projectRoot, home, env } = {}) {
  assertNoIsolationKeys(env);
  return {
    ...inheritedServerEnv(),
    // backlog.fix.test-suite-takes-real-governor-tokens: no NODE_ENV=test or RKS_TEST_MODE=1, so the
    // server's token gate and boot hooks check are armed. A spec that calls a protected tool takes a
    // token from rks_governor_init first, and the fixture carries .routekit/hooks/.
    RKS_SKIP_PREFLIGHT: "1",
    RKS_SKIP_LLM: "1",

    // backlog.fix.exec-qa-review-no-env-bypass: no variable switches off exec's QA review.

    // Point loadContext() at test fixture (no registry needed)
    ROUTEKIT_PROJECT_ROOT: projectRoot,
    ROUTEKIT_PROJECT_ID: "test-project",
    // Suppress CLAUDE_PROJECT_DIR to avoid hooks check using wrong path
    CLAUDE_PROJECT_DIR: projectRoot,
    ...(env || {}),
    // backlog.fix.test-suite-takes-real-governor-tokens: the spawned server's project registry is a
    // not-yet-existing file in its temp HOME, pinned after env, never the live projects/index.jsonl. The
    // seam (resolveRegistryPath in packages/cli/src/project/index.js) reads RKS_REGISTRY_PATH only while
    // VITEST is set, so the pin holds for a server spawned from a vitest run and is inert under node --test.
    RKS_REGISTRY_PATH: path.join(home, "registry.jsonl"),
    ...isolationEnv(home),
  };
}

/** The temp HOME the harness created for a fixture dir (undefined once cleaned up). */
export function fixtureHomeOf(dir) {
  return FIXTURE_HOMES.get(dir);
}

/** The temp HOME the harness created for a client transport (undefined once closed). */
export function clientHomeOf(transport) {
  return CLIENT_HOMES.get(transport);
}

/**
 * The body of the module-level `after` sweep: removes every tracked fixture and every tracked temp
 * HOME (fixture and client). closeTestClient and cleanupTempFixture tolerate what it already removed.
 */
export async function sweepTempState() {
  for (const [dir, handle] of LIVE_FIXTURES) {
    try { handle.cleanup(); } catch { /* best-effort */ }
    LIVE_FIXTURES.delete(dir);
  }
  for (const [dir, home] of FIXTURE_HOMES) {
    removeTempHome(home);
    FIXTURE_HOMES.delete(dir);
  }
  for (const [transport, home] of CLIENT_HOMES) {
    removeTempHome(home);
    CLIENT_HOMES.delete(transport);
  }
}

after(() => sweepTempState());

/**
 * Build a temp copy of the test fixture (git-initialized). Returns the temp
 * dir path string for back-compat with existing callers; cleanup is
 * auto-registered with the active test's afterEach hook so leaks are
 * impossible even if the caller forgets to invoke cleanupTempFixture(dir).
 *
 * Preferred shape for new callers is withTempFixture(fn) below.
 */
export function createTempFixture() {
  const handle = makeTempDirWithCleanup("mcp-contract-");
  const tmpDir = handle.dir;
  cpRecursive(FIXTURE_DIR, tmpDir);
  // The fixture's git runs against its own temp HOME (outside the fixture dir), never the real one.
  const home = makeTempHome("mcp-contract-home-");
  LIVE_FIXTURES.set(tmpDir, handle);
  FIXTURE_HOMES.set(tmpDir, home);
  // Initialize git repo so git-dependent tools don't crash
  try {
    execSync("git init && git add -A && git commit -m 'initial'", {
      cwd: tmpDir,
      stdio: "pipe",
      timeout: 30_000,
      env: buildFixtureGitEnv(home),
    });
  } catch (err) {
    // The caller never receives this dir, so release it and its temp HOME now.
    cleanupTempFixture(tmpDir);
    throw err;
  }
  return tmpDir;
}

/**
 * Remove a temp fixture directory. Idempotent — safe to call even if the
 * auto-cleanup hook already ran. Legacy callers continue to invoke this
 * explicitly; new callers should prefer withTempFixture(fn).
 */
export function cleanupTempFixture(tmpDir) {
  if (!tmpDir) return;
  if (!tmpDir.startsWith(os.tmpdir())) return;
  removeTempHome(FIXTURE_HOMES.get(tmpDir));
  FIXTURE_HOMES.delete(tmpDir);
  const handle = LIVE_FIXTURES.get(tmpDir);
  if (handle) {
    try { handle.cleanup(); } catch { /* best-effort */ }
    LIVE_FIXTURES.delete(tmpDir);
    return;
  }
  // Not tracked — fall back to direct rm (legacy callers that bypassed
  // createTempFixture for some reason).
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

/**
 * Callback-shape variant: create a fixture, run fn(dir), clean up in finally.
 * New code should prefer this over the createTempFixture / cleanupTempFixture
 * pair — the cleanup is unconditional even if fn throws.
 */
export async function withTempFixture(fn) {
  if (typeof fn !== "function") {
    throw new TypeError("withTempFixture: fn must be a function");
  }
  const dir = createTempFixture();
  try {
    return await Promise.resolve(fn(dir));
  } finally {
    cleanupTempFixture(dir);
  }
}

/**
 * Create an MCP client connected to the server via stdio.
 * The server's token gate and boot hooks check are armed: a protected tool needs a token from
 * rks_governor_init (backlog.fix.test-suite-takes-real-governor-tokens).
 */
export async function createTestClient(opts = {}) {
  const projectRoot = opts.projectRoot || FIXTURE_DIR;
  // Refuse a HOME-family key before creating anything or spawning the server.
  assertNoIsolationKeys(opts.env);
  const home = makeTempHome("mcp-contract-client-home-");

  let transport;
  try {
    transport = new StdioClientTransport({
      command: "node",
      args: [SERVER_PATH],
      env: buildServerEnv({ projectRoot, home, env: opts.env }),
    });
  } catch (err) {
    removeTempHome(home);
    throw err;
  }
  CLIENT_HOMES.set(transport, home);

  const client = new Client(
    { name: "mcp-contract-test", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);
  } catch (err) {
    try { await transport.close(); } catch { /* best-effort */ }
    removeTempHome(home);
    CLIENT_HOMES.delete(transport);
    throw err;
  }
  return { client, transport };
}

/**
 * Disconnect the MCP client and close transport.
 */
export async function closeTestClient({ client, transport }) {
  try {
    await client.close();
  } catch {
    // Best-effort cleanup
  }
  try {
    await transport.close();
  } catch {
    // Best-effort cleanup
  }
  // The client's temp HOME; tolerates one the sweep already removed.
  removeTempHome(CLIENT_HOMES.get(transport));
  CLIENT_HOMES.delete(transport);
}

/**
 * Call a tool and return parsed JSON result.
 */
export async function callTool(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text;
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Response text is not JSON — that's fine, return raw
  }
  return { raw: result, parsed, text };
}

/**
 * Call a tool, catching any errors.
 * Returns { threw: false, result } on success or { threw: true, error } on failure.
 */
export async function callToolSafe(client, name, args = {}) {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { threw: false, result };
  } catch (err) {
    return { threw: true, error: err };
  }
}

// ── Internal helpers ──

function cpRecursive(src, dest) {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      cpRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}
