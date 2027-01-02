// CREATE FILE: tests/unit/agents/agent-search-honor-read-policy.test.mjs
/**
 * backlog.fix.agent-read-tools-honor-read-policy (part 3 of 6): runExhaustiveSearch withholdContent.
 * The fixture and helpers are the same as part 1 (agent-read-tools-honor-read-policy.test.mjs),
 * repeated here so this file runs on its own.
 *
 * Unit tier. This file spawns no subprocess. The real runExhaustiveSearch runs its git anchor probe
 * with HOME, USERPROFILE and XDG_CONFIG_HOME pointed at a temp dir. Fixtures are made-up sentinel
 * files in per-test temp dirs under os.tmpdir(); no real .env, ~/.ssh or /etc/routekit is read.
 * contentEgressDecision is wrapped so a test can substitute a decision; by default the real one runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const h = vi.hoisted(() => ({ override: null }));
vi.mock("../../../packages/mcp-rks/src/shared/content-egress-policy.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    contentEgressDecision: (...args) => (h.override ? h.override(...args) : real.contentEgressDecision(...args)),
  };
});

import * as researchModule from "../../../packages/mcp-rks/src/agents/research.mjs";
import { createPlannerAgent } from "../../../packages/mcp-rks/src/agents/planner.mjs";
import { buildAgentTools, createToolHandlers } from "../../../packages/mcp-rks/src/agents/agent-tools-mcp-server.mjs";
import { createHandlerRegistry } from "../../../packages/mcp-rks/src/server/handlers/registry.mjs";
import { registerRagHandlers } from "../../../packages/mcp-rks/src/server/handlers/rag.mjs";
import { contentEgressDecision } from "../../../packages/mcp-rks/src/shared/content-egress-policy.mjs";
import * as ragTools from "@routekit/rag/tools";

const { runExhaustiveSearch, EXHAUSTIVE_SKIP_REASONS, isDotenvSecretPath } = ragTools;

const createResearchAgent = researchModule.createResearchAgent;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SETTINGS_PATH = path.join(REPO_ROOT, ".claude", "settings.json");
const PROJECT_ID = "agent-read-policy-fixture";
const MODEL_OUT = { ok: true, answer: "a", sources: [], confidence: 0.5 };

function readDenyGlobs() {
  const settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
  const deny = Array.isArray(settings?.permissions?.deny) ? settings.permissions.deny : [];
  return deny
    .filter((entry) => typeof entry === "string" && entry.startsWith("Read(") && entry.endsWith(")"))
    .map((entry) => entry.slice("Read(".length, -1));
}
const DENY_GLOBS = readDenyGlobs();

// One or more made-up representative paths per Read deny glob, mixed case included.
const REPRESENTATIVES = Object.freeze({
  "**/.env*": [".env.example", "cfg/.ENV.Sample", "cfg2/.env.template"],
  "**/.mcp.json": ["tools/.mcp.json"],
  "**/.dev.vars*": [".dev.vars.local"],
  "**/*.pem": ["certs/server.PEM"],
  "**/*.key": ["keys/signing.key"],
  "**/secrets/**": ["secrets/token.txt"],
  "**/credentials/**": ["credentials/svc.txt"],
  "**/.aws/**": [".aws/config"],
  "**/.ssh/**": [".ssh/id_ed25519"],
  "**/config/database.yml": ["app/config/database.yml"],
  "**/config/credentials.json": ["config/credentials.json"],
  "**/.npmrc": [".npmrc"],
  "**/.pypirc": [".pypirc"],
  "**/credentials*": ["Credentials.txt"],
});
const PROTECTED = Object.freeze(
  Object.entries(REPRESENTATIVES)
    .flatMap(([glob, rels]) => rels.map((rel) => ({ glob, rel })))
    .map((entry, i) => {
      const sentinel = `QA_PROTECTED_SENTINEL_${i}_c5e1`;
      return Object.freeze({ ...entry, sentinel, body: `TOKEN=${sentinel}\n` });
    }),
);
const PROTECTED_BY_REL = Object.freeze(Object.fromEntries(PROTECTED.map((p) => [p.rel, p])));

const ORDINARY_REL = "src/ordinary.mjs";
const ORDINARY_SENTINEL = "ORDINARY_SENTINEL_91fb";
const ORDINARY_BODY = `export const marker = "${ORDINARY_SENTINEL}";\n`;
// Made-up dotenv fixtures. Every line holds "TOKEN=", so a "TOKEN=" search targets them too.
const DOTENV_FILES = Object.freeze([
  Object.freeze({ rel: ".env", name: "QA_DOTENV_TOKEN", sentinel: "qa-dotenv-value-3b7e" }),
  Object.freeze({ rel: ".env.local", name: "QA_LOCAL_TOKEN", sentinel: "qa-dotenv-local-value-8d20" }),
]);
const EXTRA_DOTENV = Object.freeze([
  Object.freeze({ rel: ".envrc", sentinel: "QA_ENVRC_SENTINEL_51d0" }),
  Object.freeze({ rel: ".env.d/inner.txt", sentinel: "QA_ENVD_SENTINEL_7a2c" }),
]);
const LINK_REL = "notes/link.txt";
const PLAIN_LINK_REL = "notes/plain-link.txt";
const ENV_LINK_REL = "notes/envlink.txt";
const DIR_LINK_REL = "notes/secdir";
const LINK_TARGET_REL = "secrets/token.txt";
const LINK_SENTINEL = PROTECTED_BY_REL[LINK_TARGET_REL].sentinel;
const ENV_SECRETS = Object.freeze([DOTENV_FILES[0].sentinel, DOTENV_FILES[0].name]);
const DOTENV_SECRETS = Object.freeze([
  ...DOTENV_FILES.flatMap((d) => [d.sentinel, d.name]),
  ...EXTRA_DOTENV.map((e) => e.sentinel),
]);
const ALL_SECRETS = Object.freeze([...PROTECTED.map((p) => p.sentinel), ...DOTENV_SECRETS]);
// Every file read_file must refuse: one per Read deny glob, plus .env and .env.local (no names-only stub).
const READ_CASES = Object.freeze([
  ...PROTECTED.map((p) => ({ rel: p.rel, secrets: [p.sentinel] })),
  ...DOTENV_FILES.map((d) => ({ rel: d.rel, secrets: [d.sentinel, d.name] })),
]);
const LINK_CASES = Object.freeze([
  { rel: LINK_REL, secrets: [LINK_SENTINEL] },
  { rel: ENV_LINK_REL, secrets: [...ENV_SECRETS] },
]);
const READ_CASES_WITH_LINKS = Object.freeze([...READ_CASES, ...LINK_CASES]);
const PROTECTED_CASES = Object.freeze(READ_CASES_WITH_LINKS.map((c) => ({ rel: c.rel, sentinel: c.secrets })));
// What a search at scope "." withholds under the read policy: a protected directory is one entry.
const EXPECTED_WITHHELD_ROOT = Object.freeze([
  ".aws", ".dev.vars.local", ".env", ".env.d", ".env.example", ".env.local", ".envrc", ".npmrc", ".pypirc",
  ".ssh", "Credentials.txt", "app/config/database.yml", "certs/server.PEM", "cfg/.ENV.Sample", "cfg2/.env.template",
  "config/credentials.json", "credentials", "keys/signing.key", ENV_LINK_REL, LINK_REL, DIR_LINK_REL, "secrets",
  "tools/.mcp.json",
].sort());
const EXPECTED_WITHHELD = EXPECTED_WITHHELD_ROOT;
// What the .env* floor alone withholds at scope "." (no withholdContent).
const EXPECTED_DOTENV_WITHHELD = Object.freeze([
  ".env", ".env.d", ".env.example", ".env.local", ".envrc", "cfg/.ENV.Sample", "cfg2/.env.template", ENV_LINK_REL,
].sort());
// Scopes both entrances must refuse outright (AC8a): .env*, policy-protected, missing and symlinked.
const ENTRANCE_REFUSED_SCOPES = Object.freeze([
  ".env", ".env.example", ENV_LINK_REL, "secrets", "secrets/token.txt", "tools/.mcp.json", LINK_REL, DIR_LINK_REL, "secrets/nope.txt",
]);
const DOTENV_FAMILY = /^\.env/i;
const MINI_A = "MINI_A_SENTINEL_0c4e";
const MINI_B = "MINI_B_SENTINEL_d91a";

const REFUSAL_REASONS = Object.freeze([
  "no_project_root", "invalid_path", "absolute_path", "outside_project_root",
  "protected_basename", "protected_extension", "protected_directory", "protected_path",
  "control_character", "backslash_in_path", "short_name_alias", "realpath_failed", "classification_failed",
]);
const DECISION_OVERRIDES = Object.freeze([
  ...REFUSAL_REASONS.map((reason) => ({ label: reason, reason, decide: () => ({ allowed: false, reason }) })),
  { label: "throws", reason: "classification_failed", decide: () => { throw new Error("qa decision exploded"); } },
  { label: "undefined", reason: "classification_failed", decide: () => undefined },
  { label: "allowed-string", reason: "classification_failed", decide: () => ({ allowed: "true" }) },
]);
const REFUSED = Object.freeze({ withheld: true, reason: true, error: true, hasContent: false, stub: false, leaked: [] });
// Amendment 3: protected paths that do not exist, each with the reason contentEgressDecision gives its name.
const MISSING_PROTECTED = Object.freeze([
  Object.freeze(["secrets/nope.txt", "protected_directory"]),
  Object.freeze([".env.missing", "protected_basename"]),
  Object.freeze(["keys/absent.key", "protected_extension"]),
]);
// AC11: protected paths, present and missing, that no read path may stat, resolve or read.
const NO_TOUCH = Object.freeze(["secrets/token.txt", "secrets/nope.txt", ".env", ".env.missing", "certs/server.PEM"]);
const TRAVERSAL_BLOCKED = Object.freeze({ error: "Path traversal blocked — must be within project root" });
const HELPER_UNAVAILABLE = /content-egress helper unavailable/;
const CALLBACK_FAILURE = /withholdContent threw or gave a non-boolean answer/;

// AC11: pass-through spies on every call that can stat, resolve or read a path. The returned function
// counts calls by the named spies whose path argument is the typed path or lies under it. It makes no
// fs call itself, so counting never adds a call (root is already a real path).
function spyTouches() {
  const nativeRealpath = fs.realpathSync.native;
  const spies = {
    existsSync: vi.spyOn(fs, "existsSync"),
    statSync: vi.spyOn(fs, "statSync"),
    lstatSync: vi.spyOn(fs, "lstatSync"),
    realpathSync: vi.spyOn(fs, "realpathSync"),
    readFileSync: vi.spyOn(fs, "readFileSync"),
    fspReadFile: vi.spyOn(fsp, "readFile"),
  };
  if (typeof nativeRealpath === "function" && typeof fs.realpathSync.native !== "function") fs.realpathSync.native = nativeRealpath;
  return (rel, names = Object.keys(spies)) => {
    const typed = path.resolve(root, rel);
    return names
      .flatMap((name) => spies[name].mock.calls)
      .map((args) => pathArg(args[0]))
      .filter((p) => p !== null)
      .map((p) => path.resolve(root, p))
      .filter((p) => p === typed || p.startsWith(typed + path.sep)).length;
  };
}

const ENV_KEYS = [
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "ROUTEKIT_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID",
  "RKS_VIA", "RKS_VIA_DEFAULT", "QA_DOTENV_TOKEN", "QA_LOCAL_TOKEN",
];
const RAG_SCHEMAS = Object.freeze({
  ragInitSchema: z.object({ projectId: z.string() }).passthrough(),
  ragEmbedSchema: z.object({ projectId: z.string() }).passthrough(),
  ragQuerySchema: z.object({ projectId: z.string() }).passthrough(),
  ragCompactSchema: z.object({ projectId: z.string() }).passthrough(),
  memorySaveSchema: z.object({ projectId: z.string() }).passthrough(),
  fetchRawSchema: z.object({ projectId: z.string() }).passthrough(),
});

let parent;
let root;
let mini;
const savedEnv = {};

const toPosix = (p) => String(p).split(path.sep).join("/");

function write(rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return rel;
}

function pathArg(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof URL) return fileURLToPath(value);
  return null;
}

// Pass-through spies on every content-read entry point. The returned function counts calls whose
// path argument resolves to the typed or the real path of a fixture.
function spyContentReads() {
  const spies = [
    vi.spyOn(fs, "readFileSync"),
    vi.spyOn(fs, "openSync"),
    vi.spyOn(fs, "createReadStream"),
    vi.spyOn(fsp, "readFile"),
    vi.spyOn(fsp, "open"),
  ];
  return (rel) => {
    const typed = path.resolve(root, rel);
    const targets = new Set([typed]);
    try {
      targets.add(fs.realpathSync(typed));
    } catch {
      // a missing path has only its typed form
    }
    return spies
      .flatMap((s) => s.mock.calls)
      .map((args) => pathArg(args[0]))
      .filter((p) => p !== null && targets.has(path.resolve(p))).length;
  };
}

function readOutcome(res, secrets) {
  const text = JSON.stringify(res ?? null);
  const isObject = res !== null && typeof res === "object";
  return {
    withheld: res?.withheld === true,
    reason: typeof res?.reason === "string" && res.reason.length > 0,
    error: typeof res?.error === "string" && res.error.length > 0,
    hasContent: isObject && "content" in res,
    stub: isObject && ("variableNames" in res || "redacted" in res),
    leaked: (Array.isArray(secrets) ? secrets : [secrets]).filter((s) => text.includes(s)),
  };
}

// Pass-through spies on the walk's stat, list and read entry points. The returned function counts
// calls whose path argument is the typed or real path of a fixture, or lies under it.
function spyWalk() {
  const spies = Object.fromEntries(["statSync", "readdirSync", "readFileSync"].map((name) => [name, vi.spyOn(fs, name)]));
  return (rel, base = root, names = Object.keys(spies)) => {
    const typed = path.resolve(base, rel);
    const targets = [typed];
    try {
      const real = fs.realpathSync(typed);
      if (real !== typed) targets.push(real);
    } catch {
      // a missing path has only its typed form
    }
    return names
      .flatMap((name) => spies[name].mock.calls)
      .map((args) => pathArg(args[0]))
      .filter((p) => p !== null)
      .map((p) => path.resolve(p))
      .filter((p) => targets.some((t) => p === t || p.startsWith(t + path.sep))).length;
  };
}

// Runs a search that must be refused and reports what it observed, without asserting.
function refusalOutcome(run, scope) {
  try {
    const r = run();
    return { threw: false, ok: r?.ok, leaked: ALL_SECRETS.filter((s) => JSON.stringify(r ?? null).includes(s)) };
  } catch (err) {
    const msg = String(err?.message ?? err);
    return {
      threw: true,
      namesScope: msg.includes(scope),
      refused: /refused/i.test(msg),
      missingMessage: msg.includes("does not exist"),
      leaked: ALL_SECRETS.filter((s) => msg.includes(s)),
    };
  }
}
const REFUSED_SCOPE = Object.freeze({ threw: true, namesScope: true, refused: true, missingMessage: false, leaked: [] });

const withheldPaths = (r) => (Array.isArray(r?.skipped) ? r.skipped : [])
  .filter((s) => s.reason === "content_withheld")
  .map((s) => toPosix(s.path))
  .sort();
const leakedSentinels = (r) => {
  const text = JSON.stringify(r ?? null);
  return ALL_SECRETS.filter((s) => text.includes(s));
};
const dotenvLeaks = (r) => {
  const text = JSON.stringify(r ?? null);
  return DOTENV_SECRETS.filter((s) => text.includes(s));
};
const researchAgent = () => createResearchAgent({ projectId: PROJECT_ID, query: "q", projectRoot: root });
const toolOf = (agent, name) => agent.tools.find((t) => t.name === name);
const plannerReadFile = () =>
  createPlannerAgent({ projectId: PROJECT_ID, storyId: "backlog.t.x", projectRoot: root }).tools.find((t) => t.name === "read_file");

// claude-cli backend: the tool object rks-agent-tools serves, called the way its MCP server calls it.
async function cliCall(name, input) {
  const { tools } = buildAgentTools({ agent: "research", projectId: PROJECT_ID, projectRoot: root });
  const handlers = createToolHandlers({ tools, agent: "research", projectId: PROJECT_ID });
  const res = await handlers.callTool(name, input);
  return JSON.parse(res.content[0].text);
}

// server.mjs injects contentEgressDecision through the registerRagHandlers helpers object. The handler
// tests pass the same (wrapped) module export, so h.override reaches it; helperOverrides replaces it.
// One registration; the returned function calls its rks_exhaustive_search handler (AC10 logs once per registration).
function exhaustiveCaller(helperOverrides = { contentEgressDecision }) {
  const registry = createHandlerRegistry();
  registerRagHandlers(registry, RAG_SCHEMAS, { getDendronContext: () => ({ projectRoot: root, notesDir: path.join(root, "notes") }), ...helperOverrides });
  const handler = registry.lookupHandler("rks_exhaustive_search");
  return async (args) => {
    const ctx = Object.freeze({ tool: "rks_exhaustive_search", args, activeToken: undefined, governorToken: undefined });
    const res = await handler(args, ctx);
    return JSON.parse(res.content[0].text);
  };
}

async function callExhaustive(args, helperOverrides = { contentEgressDecision }) {
  return exhaustiveCaller(helperOverrides)(args);
}

// loadContext loads <root>/.env into process.env (dotenv); ENV_KEYS restores the fixture's variables after each test.

beforeEach(() => {
  h.override = null;
  parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-agent-read-policy-")));
  root = path.join(parent, "proj");
  fs.mkdirSync(root);
  const home = path.join(parent, "home");
  fs.mkdirSync(home);
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  delete process.env.RKS_VIA;
  delete process.env.RKS_VIA_DEFAULT;
  process.env.ROUTEKIT_PROJECT_ROOT = root;
  process.env.ROUTEKIT_PROJECT_ID = PROJECT_ID;
  write(".rks/project.json", JSON.stringify({ id: PROJECT_ID, root, kgFile: "routekit/kg.yaml" }));
  write("routekit/kg.yaml", "project: fixture\n");
  write(ORDINARY_REL, ORDINARY_BODY);
  for (const p of PROTECTED) write(p.rel, p.body);
  for (const d of DOTENV_FILES) write(d.rel, `${d.name}=${d.sentinel}\n`);
  for (const e of EXTRA_DOTENV) write(e.rel, `TOKEN=${e.sentinel}\n`);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.symlinkSync(path.join(root, LINK_TARGET_REL), path.join(root, LINK_REL));
  fs.symlinkSync(path.join(root, ORDINARY_REL), path.join(root, PLAIN_LINK_REL));
  fs.symlinkSync(path.join(root, ".env"), path.join(root, ENV_LINK_REL));
  fs.symlinkSync(path.join(root, "secrets"), path.join(root, DIR_LINK_REL));
  // A second, minimal project for the primitive's own withholdContent tests.
  mini = path.join(parent, "mini");
  fs.mkdirSync(path.join(mini, "sub"), { recursive: true });
  fs.writeFileSync(path.join(mini, "a.txt"), `TOKEN=${MINI_A}\n`);
  fs.writeFileSync(path.join(mini, "sub", "b.txt"), `TOKEN=${MINI_B}\n`);
});

afterEach(() => {
  vi.restoreAllMocks();
  h.override = null;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(parent, { recursive: true, force: true });
});

describe("runExhaustiveSearch withholdContent", () => {
  const withholdOnly = (name) => (rel) => toPosix(rel) === name;

  it("EXHAUSTIVE_SKIP_REASONS.CONTENT_WITHHELD is content_withheld", () => {
    expect(EXHAUSTIVE_SKIP_REASONS.CONTENT_WITHHELD).toBe("content_withheld");
  });

  it("a withheld file is never stat'ed or read and contributes no hit, count, file entry, line or excerpt in either mode", () => {
    const touched = spyWalk();
    const full = runExhaustiveSearch(mini, { pattern: "TOKEN=", path: ".", withholdContent: withholdOnly("a.txt") });
    const counted = runExhaustiveSearch(mini, { pattern: "TOKEN=", path: ".", countOnly: true, withholdContent: withholdOnly("a.txt") });
    expect(touched("a.txt", mini)).toBe(0);
    // Positive control for the spies: the searched sibling is stat'ed and read.
    expect(touched("sub/b.txt", mini)).toBeGreaterThan(0);
    expect({ matchCount: full.matchCount, fileCount: full.fileCount, results: full.results, exhaustive: full.exhaustive })
      .toEqual({ matchCount: 1, fileCount: 1, results: [{ file: "sub/b.txt", line: 1, text: `TOKEN=${MINI_B}` }], exhaustive: false });
    expect({ matchCount: counted.matchCount, fileCount: counted.fileCount, exhaustive: counted.exhaustive })
      .toEqual({ matchCount: 1, fileCount: 1, exhaustive: false });
    expect(full.skipped).toEqual([{ path: "a.txt", reason: "content_withheld" }]);
    expect(counted.skipped).toEqual(full.skipped);
    expect(JSON.stringify([full, counted])).not.toContain(MINI_A);
  });

  it("a withheld directory is never stat'ed, listed or descended and is listed once, without its children", () => {
    const touched = spyWalk();
    const r = runExhaustiveSearch(mini, { pattern: "TOKEN=", path: ".", withholdContent: withholdOnly("sub") });
    expect(touched("sub", mini)).toBe(0);
    expect(touched("a.txt", mini)).toBeGreaterThan(0);
    expect(r.skipped).toEqual([{ path: "sub", reason: "content_withheld" }]);
    expect(r.results).toEqual([{ file: "a.txt", line: 1, text: `TOKEN=${MINI_A}` }]);
    expect(r.exhaustive).toBe(false);
    expect(JSON.stringify(r)).not.toContain(MINI_B);
  });

  it("skipped lists content_withheld identically for a pattern the entry holds and one it does not", () => {
    const holds = runExhaustiveSearch(mini, { pattern: "TOKEN=", path: ".", withholdContent: withholdOnly("a.txt") });
    const absent = runExhaustiveSearch(mini, { pattern: "NO_SUCH_TOKEN_QA_4410", path: ".", withholdContent: withholdOnly("a.txt") });
    expect(absent.skipped).toEqual(holds.skipped);
    expect(holds.skipped).toEqual([{ path: "a.txt", reason: "content_withheld" }]);
    expect({ holds: holds.exhaustive, absent: absent.exhaustive }).toEqual({ holds: false, absent: false });
  });

  it("a throwing or non-false callback withholds and only false lets the entry be searched; a throw or non-boolean answer adds one path-free warning with the count and true adds none", () => {
    const variants = [
      { label: "throws", cb: () => { throw new Error("qa callback exploded"); }, fails: true },
      { label: "undefined", cb: () => undefined, fails: true },
      { label: "null", cb: () => null, fails: true },
      { label: "string", cb: () => "no", fails: true },
      { label: "zero", cb: () => 0, fails: true },
      { label: "true", cb: () => true, fails: false },
    ];
    const outcomes = variants.map(({ label, cb }) => {
      const r = runExhaustiveSearch(mini, { pattern: "TOKEN=", path: ".", withholdContent: cb });
      const withheld = withheldPaths(r);
      const warnings = Array.isArray(r.warnings) ? r.warnings.map(String) : [];
      return {
        label,
        matchCount: r.matchCount,
        withheld,
        leaked: [MINI_A, MINI_B].filter((s) => JSON.stringify(r).includes(s)),
        warningCount: warnings.length,
        // One entry that states the count (2: a.txt and sub) and that each was withheld unread, fail closed.
        failureWarnings: warnings.filter((w) => CALLBACK_FAILURE.test(w) && /\b2\b/.test(w) && w.includes("fail closed")).length,
        warningNamesPath: warnings.some((w) => withheld.some((p) => w.includes(p) || w.includes(path.basename(p)))),
      };
    });
    expect(outcomes).toEqual(variants.map(({ label, fails }) => ({
      label, matchCount: 0, withheld: ["a.txt", "sub"], leaked: [], warningCount: fails ? 1 : 0, failureWarnings: fails ? 1 : 0, warningNamesPath: false,
    })));
    const allowed = runExhaustiveSearch(mini, { pattern: "TOKEN=", path: ".", withholdContent: () => false });
    expect(allowed.matchCount).toBe(2);
    expect(allowed.skipped).toEqual([]);
    expect(allowed.warnings).toEqual([]);
  });

  it("a callback that throws or answers a non-boolean for the scope itself throws a distinct callback-failure refusal", () => {
    const touched = spyWalk();
    const variants = [
      { label: "throws", cb: () => { throw new Error("qa scope callback exploded"); } },
      { label: "undefined", cb: () => undefined },
    ];
    const outcomes = variants.flatMap(({ label, cb }) => [false, true].map((countOnly) => {
      let message = null;
      try {
        runExhaustiveSearch(mini, { pattern: "TOKEN=", path: "sub", countOnly, withholdContent: cb });
      } catch (err) {
        message = String(err?.message ?? err);
      }
      const text = message ?? "";
      return {
        label,
        countOnly,
        threw: message !== null,
        refused: text.includes("refused"),
        callbackFailed: text.includes("callback") && text.includes("threw or gave a non-boolean answer"),
        policyText: text.includes("is a path the read policy protects"),
        leaked: text.includes(MINI_B),
      };
    }));
    expect(outcomes).toEqual(variants.flatMap(({ label }) => [false, true].map((countOnly) => ({
      label, countOnly, threw: true, refused: true, callbackFailed: true, policyText: false, leaked: false,
    }))));
    expect(touched("sub", mini)).toBe(0);
    // Control: a callback that refuses the scope gets the read-policy refusal text, not the callback-failure text.
    expect(() => runExhaustiveSearch(mini, { pattern: "TOKEN=", path: "sub", withholdContent: () => true })).toThrow(/is a path the read policy protects/);
  });

  it("without withholdContent a protected non-dotenv file is searched as today", () => {
    const opened = spyContentReads();
    const r = runExhaustiveSearch(root, { pattern: "TOKEN=", path: "secrets" });
    expect(r.matchCount).toBe(1);
    expect(r.results).toEqual([{ file: LINK_TARGET_REL, line: 1, text: `TOKEN=${LINK_SENTINEL}` }]);
    expect(r.skipped).toEqual([]);
    expect(opened(LINK_TARGET_REL)).toBeGreaterThan(0);
  });

});
