#!/usr/bin/env node

// ── CRITICAL: Redirect console.log to stderr for MCP stdio safety ──────
// MCP uses stdio transport — STDOUT is the JSON-RPC communication channel.
// ANY console.log (from our code OR dependencies like @xenova/transformers)
// corrupts the protocol, causing Claude Code to kill/restart the server.
// This must be the FIRST thing that runs, before any imports that might log.
const _origLog = console.log;
console.log = (...args) => console.error(...args);

import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';
import { readFileSync } from 'fs';
import {
  RECOGNIZED_CREDENTIAL_KEYS,
  resolveSources,
  formatProvenanceLines,
  checkRequiredCredential,
} from '../src/llm/credential-preflight.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from project root (3 levels up: bin -> mcp-rks -> packages -> root)
const projectRoot = path.resolve(__dirname, '..', '..', '..');

// Bug 8: snapshot which recognized credential keys are ALREADY in process.env before dotenv runs.
// These are the ambient/shell keys (e.g. a ~/.zshenv export) — first-wins means they shadow any
// project .env value, so capturing them here is what lets the preflight attribute a key's source.
// Presence only — never store the value.
const shellCredentialSnapshot = {};
for (const key of RECOGNIZED_CREDENTIAL_KEYS) {
  if (process.env[key] !== undefined) shellCredentialSnapshot[key] = true;
}

// backlog.fix.subscription-opt-in-read-consistency: which subscription opt-in key is already in
// process.env before either dotenv load. One absent now and present after the loads was COPIED by
// dotenv; resolveInitCredential's default path discounts that copy and reads the project .env
// fresh, as the hooks do. Presence only here; the classification runs after the loads.
const OPT_IN_PROVENANCE_KEYS = ['RKS_SUBSCRIPTION_CREDENTIAL'];
const optInPresentBeforeDotenv = OPT_IN_PROVENANCE_KEYS.filter((key) => process.env[key] !== undefined);

// backlog.fix.mcp-boot-dotenv-bypass-vars: the token-gate bypass variables (server.mjs reads them
// per request to skip the governor-token gate) must never come from a .env file.
// backlog.fix.skip-preflight-bypass-wording: RKS_SKIP_PREFLIGHT stays on this list but is no longer a
// token-gate bypass variable (backlog.fix.preflight-no-env-bypass). It is still kept out of .env
// files, and its removal line below does not call it a bypass. Snapshot which are
// already in the real process env before either dotenv load; after the loads, any absent now and
// present then was COPIED by dotenv and is deleted. Presence only — never store the value.
const TOKEN_GATE_BYPASS_KEYS = ['RKS_SKIP_PREFLIGHT', 'RKS_TEST_MODE', 'NODE_ENV'];
const bypassPresentBeforeDotenv = new Set(TOKEN_GATE_BYPASS_KEYS.filter((key) => process.env[key] !== undefined));

// backlog.fix.lane-and-lease-identity-not-from-project-env: the lane (RKS_VIA, RKS_VIA_DEFAULT, read by
// lane-policy.mjs envLane and project-lease.mjs resolveAttribution), the lease holder
// (RKS_DISPATCH_RUN_ID, holder key run:<id>) and the recorded actor (RKS_ACTOR, resolveAttribution and
// the Rks-Provenance trailer) are launcher-set. A repo's own .env is agent-writable, so a value either
// dotenv load below copies in is deleted, as for the bypass keys. bin/plan-worker.mjs strips the same
// keys from its own .env load; keep the lists equal. Presence only.
const LAUNCH_IDENTITY_KEYS = ['RKS_VIA', 'RKS_VIA_DEFAULT', 'RKS_DISPATCH_RUN_ID', 'RKS_ACTOR'];
const identityPresentBeforeDotenv = new Set(LAUNCH_IDENTITY_KEYS.filter((key) => process.env[key] !== undefined));

// Load project-specific .env first (ROUTEKIT_PROJECT_ROOT set via .mcp.json env section)
// dotenv.config does NOT override already-set env vars, so first call wins per variable.
const runtimeProjectRoot = process.env.ROUTEKIT_PROJECT_ROOT;
const orderedEnvSources = [];
if (runtimeProjectRoot) {
  const runtimeEnvPath = path.join(runtimeProjectRoot, '.env');
  const runtimeResult = dotenv.config({ path: runtimeEnvPath });
  orderedEnvSources.push({ path: runtimeEnvPath, parsed: runtimeResult.parsed || {} });
}
const rootEnvPath = path.join(projectRoot, '.env');
const rootResult = dotenv.config({ path: rootEnvPath });
orderedEnvSources.push({ path: rootEnvPath, parsed: rootResult.parsed || {} });

// backlog.fix.mcp-boot-dotenv-bypass-vars: drop bypass variables the dotenv loads introduced. A value
// set in the real process env (shell, .mcp.json env, a test harness spawn env) is kept. Name only.
for (const key of TOKEN_GATE_BYPASS_KEYS) {
  if (!bypassPresentBeforeDotenv.has(key) && process.env[key] !== undefined) {
    delete process.env[key];
    const why = key === 'RKS_SKIP_PREFLIGHT'
      ? 'RKS_SKIP_PREFLIGHT no longer bypasses any check and is not taken from .env files'
      : 'token-gate bypass variables are not taken from .env files';
    console.error(`[preflight] removed ${key} loaded from .env: ${why}`);
  }
}
// backlog.fix.lane-and-lease-identity-not-from-project-env: same rule for the lane and lease identity
// keys. A value set in the real process env (shell, routekit dispatch, routekit call, .mcp.json env, a
// test spawn env) is kept. Name only.
for (const key of LAUNCH_IDENTITY_KEYS) {
  if (!identityPresentBeforeDotenv.has(key) && process.env[key] !== undefined) {
    delete process.env[key];
    console.error(`[preflight] removed ${key} loaded from .env: lane, lease and actor identity variables are not taken from .env files`);
  }
}

function readLocalPackage() {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    return JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    return null;
  }
}

const pkg = readLocalPackage() || { name: 'mcp-rks', version: '0.0.0' };
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  // Use original console.log for CLI output (not MCP transport mode)
  _origLog(`${pkg.name} ${pkg.version}`);
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  _origLog(`${pkg.name} - lightweight MCP server shim\n\nUsage:\n  mcp-rks [--version] [--help]\n  npx mcp-rks\n\nThis package will attempt to start src/server.mjs if present.`);
  process.exit(0);
}

// Bug 8: credential preflight — runs only when actually starting the server (AFTER the
// --version/--help early exits, which must work without any credential). (1) Log the resolved
// SOURCE of each present credential key (shell env vs which .env path) so a shadowing shell export
// is a visible startup signal, not an opaque downstream auth error. (2) Fail fast if the required
// provider credential is missing. Values are never logged.
for (const line of formatProvenanceLines(resolveSources(shellCredentialSnapshot, orderedEnvSources))) {
  console.error(line);
}
try {
  checkRequiredCredential(process.env);
} catch (err) {
  // Non-fatal: the MCP server boots KEY-FREE. RAG (rks_rag_*) and other key-free tools register
  // and are reachable with no credential; the credential requirement is enforced at invoke time on
  // the LLM-backed paths (assertAnthropicCredential), so a missing key becomes a clear per-tool
  // error rather than a whole-server block. Warn (key name / provider only — never a value) so a
  // forgotten key is still fast, visible startup feedback.
  console.error(`[preflight] WARNING: ${err.message}`);
  console.error(
    '[preflight] Continuing key-free boot: RAG and other key-free tools are available; ' +
      'LLM-backed tools will error with this message until a credential is provided.'
  );
}

// Import the server module and start it explicitly.
// The module is now side-effect-free on import (composition-root refactor):
// startServer() performs hooks verification, lifecycle telemetry, project-agent
// init, and transport connection.
const serverPath = path.join(__dirname, '..', 'src', 'server.mjs');
// Record the boot dotenv provenance of the subscription opt-in BEFORE the server starts. Imported
// here, after the dotenv loads, so nothing in that module graph evaluates before process.env is
// populated. Failure is non-fatal: with no record, every process.env value is honored as env-set.
const subscriptionStatusPath = path.join(__dirname, '..', 'src', 'llm', 'claude-cli', 'subscription-status.mjs');
import(subscriptionStatusPath)
  .then(({ classifyBootDotenvCopied, recordBootDotenvCopied }) => {
    recordBootDotenvCopied(classifyBootDotenvCopied(optInPresentBeforeDotenv, process.env, OPT_IN_PROVENANCE_KEYS));
  })
  .catch((err) => console.error(`[preflight] opt-in provenance not recorded: ${err.message}`))
  .then(() => import(serverPath))
  .then(({ startServer }) => startServer())
  .catch(err => {
    console.error('Failed to load/start src/server.mjs:', err.message);
    process.exit(1);
  });
