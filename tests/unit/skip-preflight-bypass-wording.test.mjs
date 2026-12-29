// CREATE FILE: tests/unit/skip-preflight-bypass-wording.test.mjs
/**
 * backlog.fix.skip-preflight-bypass-wording: source witness. After backlog.fix.preflight-no-env-bypass,
 * RKS_SKIP_PREFLIGHT no longer bypasses the token gate, preflight or the sync plan path. This file reads
 * the edited sources and pins that the old claims are gone (AC4, AC5), that the new retired wording is
 * present, and that the strip, restore and scrub lists still name the variable (AC3).
 * Read-only: no subprocess, no network, no .env read. HOME, USERPROFILE and XDG_CONFIG_HOME point
 * under os.tmpdir() for every test and are restored afterwards.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN = "packages/mcp-rks/bin/mcp-rks.mjs";
const PROJECT_CONTEXT = "packages/mcp-rks/src/project-context.mjs";
const CALL = "packages/cli/src/cli/call.js";
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const label = ([file, text]) => `${file}: ${text}`;

// [file, text that must still be present]: the lists keep RKS_SKIP_PREFLIGHT (no behaviour change).
const LISTS = [
  [BIN, "const TOKEN_GATE_BYPASS_KEYS = ['RKS_SKIP_PREFLIGHT', 'RKS_TEST_MODE', 'NODE_ENV'];"],
  [PROJECT_CONTEXT, "RKS_SKIP_PREFLIGHT: process.env.RKS_SKIP_PREFLIGHT,"],
  [CALL, 'const BYPASS_VARS = ["RKS_SKIP_PREFLIGHT", "RKS_TEST_MODE"];'],
];

// [file, old claim that must be gone]
const PRODUCTION_STALE = [
  [CALL, "// Variables that make the server skip token validation."],
  [CALL, "variables removed (RKS_SKIP_PREFLIGHT, RKS_TEST_MODE,"],
  [BIN, "removed ${key} loaded from .env: token-gate bypass variables"],
  [PROJECT_CONTEXT, "ignored ${k} from ${projectEnvPath}: token-gate bypass variables"],
];

// [file, new wording that must be present]
const PRODUCTION_NEW = [
  [BIN, "backlog.fix.skip-preflight-bypass-wording: RKS_SKIP_PREFLIGHT"],
  [PROJECT_CONTEXT, "backlog.fix.skip-preflight-bypass-wording: RKS_SKIP_PREFLIGHT"],
  [CALL, "RKS_SKIP_PREFLIGHT no longer bypasses any check"],
];

// [file, old claim that must be gone] across the nine edited test files.
const TEST_STALE = [
  ["tests/integration/server-handler-planner.test.mjs", 'in preflight.mjs, but the value "1" ALSO forces rks_plan onto its sync path'],
  ["tests/integration/server-handler-planner.test.mjs", "so the sync-path coupling does not apply"],
  ["tests/integration/autoroute-unauthorized-retrieval-refusal.test.mjs", 'or `RKS_SKIP_PREFLIGHT === "1"`.'],
  ["tests/integration/governor-end-dispatch.test.mjs", "RKS_TEST_MODE=1, RKS_SKIP_PREFLIGHT=1) makes server.mjs skip"],
  ["tests/integration/supplied-invalid-token-autoroute-refusal.test.mjs", "RKS_SKIP_PREFLIGHT=1 or RKS_TEST_MODE=1, so callArmed"],
  ["tests/integration/tokenless-git-ship-autoroute-refusal.test.mjs", "so the token gate and preflight both run"],
  ["tests/integration/mcp-boot-dotenv-bypass-gate.test.mjs", "token-gate bypass variables (RKS_SKIP_PREFLIGHT, RKS_TEST_MODE,"],
  ["tests/unit/mcp-boot-dotenv-bypass-vars.test.mjs", "The token-gate bypass variables (RKS_SKIP_PREFLIGHT, RKS_TEST_MODE, NODE_ENV)"],
  ["tests/unit/dendron-update-fields.test.mjs", "NODE_ENV=test / RKS_SKIP_PREFLIGHT / RKS_TEST_MODE"],
  ["tests/integration/admission-conformance.test.mjs", "RKS_SKIP_LLM / RKS_SKIP_PREFLIGHT, env overrides"],
];

const HOME_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
let savedHome;
let tempHome;

beforeEach(() => {
  savedHome = Object.fromEntries(HOME_KEYS.map((k) => [k, process.env[k]]));
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "skip-preflight-wording-home-"));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  process.env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
});

afterEach(() => {
  for (const k of HOME_KEYS) {
    if (savedHome[k] === undefined) delete process.env[k];
    else process.env[k] = savedHome[k];
  }
  fs.rmSync(tempHome, { recursive: true, force: true });
});

describe("skip-preflight-bypass-wording (backlog.fix.skip-preflight-bypass-wording)", () => {
  it("strip, restore and scrub lists still name RKS_SKIP_PREFLIGHT", () => {
    const missing = LISTS.filter(([file, text]) => !read(file).includes(text)).map(label);
    expect(missing).toEqual([]);
  });

  it("production comments no longer call RKS_SKIP_PREFLIGHT a token-validation bypass", () => {
    const stale = PRODUCTION_STALE.filter(([file, text]) => read(file).includes(text)).map(label);
    const absent = PRODUCTION_NEW.filter(([file, text]) => !read(file).includes(text)).map(label);
    expect(stale).toEqual([]);
    expect(absent).toEqual([]);
  });

  it("test comments and the PLAN_OK_UNREACHABLE reason no longer credit RKS_SKIP_PREFLIGHT with any bypass", () => {
    const files = [...new Set(TEST_STALE.map(([file]) => file))];
    // Positive control: each file is read and still names the variable, so a miss is not a blind read.
    const blind = files.filter((file) => !read(file).includes("RKS_SKIP_PREFLIGHT"));
    const stale = TEST_STALE.filter(([file, text]) => read(file).includes(text)).map(label);
    expect(files).toHaveLength(9);
    expect(blind).toEqual([]);
    expect(stale).toEqual([]);
  });
});
