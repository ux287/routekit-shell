// CREATE FILE: tests/unit/agents/agent-read-tools-honor-read-policy.test.mjs
/**
 * backlog.fix.agent-read-tools-honor-read-policy (part 1 of 6): every agent read tool refuses, without
 * reading, every path contentEgressDecision refuses. This part: deny-list coverage, protectedReadRefusal
 * and research read_file on the direct backend (the inbox paths the file-share inbox relies on included).
 * The fixture and helpers are repeated in each of the six parts so every file runs on its own.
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

describe("deny-list coverage", () => {
  it("every Read deny glob in .claude/settings.json has a protected representative and the table lists no other glob", () => {
    expect(DENY_GLOBS.length).toBeGreaterThan(0);
    expect(Object.keys(REPRESENTATIVES).sort()).toEqual([...DENY_GLOBS].sort());
  });
});

describe("protectedReadRefusal", () => {
  it("is exported and returns null for an ordinary in-root file", () => {
    expect(typeof researchModule.protectedReadRefusal).toBe("function");
    expect(researchModule.protectedReadRefusal(root, path.join(root, ORDINARY_REL), ORDINARY_REL)).toBeNull();
  });

  it("refuses every Read deny representative, .env and .env.local with withheld, a reason and an error, and no content or stub", () => {
    const refuse = researchModule.protectedReadRefusal;
    expect(typeof refuse).toBe("function");
    const outcomes = READ_CASES.map((c) => ({ rel: c.rel, ...readOutcome(refuse(root, path.join(root, c.rel), c.rel), c.secrets) }));
    expect(outcomes).toEqual(READ_CASES.map((c) => ({ rel: c.rel, ...REFUSED })));
  });

  it("returns every contentEgressDecision refusal reason and fails closed on a throwing or malformed decision", () => {
    const refuse = researchModule.protectedReadRefusal;
    expect(typeof refuse).toBe("function");
    const outcomes = [];
    for (const override of DECISION_OVERRIDES) {
      h.override = override.decide;
      const res = refuse(root, path.join(root, ORDINARY_REL), ORDINARY_REL);
      outcomes.push({ label: override.label, ...readOutcome(res, ORDINARY_SENTINEL), reasonText: res?.reason });
    }
    h.override = null;
    expect(outcomes).toEqual(DECISION_OVERRIDES.map((o) => ({ label: o.label, ...REFUSED, reasonText: o.reason })));
  });
});

describe("research read_file", () => {
  it("refuses every Read deny representative, .env and .env.local without opening it, with no content, no sentinel and a ledger entry marked error", async () => {
    const opened = spyContentReads();
    const outcomes = [];
    for (const c of READ_CASES) {
      const agent = researchAgent();
      const res = await toolOf(agent, "read_file").execute({ path: c.rel });
      const ledger = agent.outputSchema.parse({ ...MODEL_OUT }).budget.read_file.paths;
      outcomes.push({
        rel: c.rel,
        ...readOutcome(res, c.secrets),
        ledgerError: ledger.some((e) => e.path === c.rel && e.error === true),
        opened: opened(c.rel),
      });
    }
    expect(outcomes).toEqual(READ_CASES.map((c) => ({ rel: c.rel, ...REFUSED, ledgerError: true, opened: 0 })));
  });

  it("refuses an ordinary-named symlink to a protected file or to .env without opening the link or its target", async () => {
    const opened = spyContentReads();
    const outcomes = [];
    for (const c of LINK_CASES) {
      const res = await toolOf(researchAgent(), "read_file").execute({ path: c.rel });
      outcomes.push({ rel: c.rel, ...readOutcome(res, c.secrets), opened: opened(c.rel) });
    }
    expect(outcomes).toEqual(LINK_CASES.map((c) => ({ rel: c.rel, ...REFUSED, opened: 0 })));
    expect(opened(LINK_TARGET_REL)).toBe(0);
    expect(opened(".env")).toBe(0);
  });

  it("reads an ordinary file and an ordinary symlink exactly as today, and the spy observes the ordinary read", async () => {
    const opened = spyContentReads();
    const res = await toolOf(researchAgent(), "read_file").execute({ path: ORDINARY_REL });
    expect(res).toEqual({ path: ORDINARY_REL, totalLines: ORDINARY_BODY.split("\n").length, offset: 0, limit: 200, content: ORDINARY_BODY });
    expect(opened(ORDINARY_REL)).toBeGreaterThan(0);
    const link = await toolOf(researchAgent(), "read_file").execute({ path: PLAIN_LINK_REL });
    expect(link.content).toBe(ORDINARY_BODY);
  });

  it("refuses an ordinary file under every refusal reason and under a throwing or malformed decision", async () => {
    const outcomes = [];
    for (const override of DECISION_OVERRIDES) {
      h.override = override.decide;
      const res = await toolOf(researchAgent(), "read_file").execute({ path: ORDINARY_REL });
      outcomes.push({ label: override.label, ...readOutcome(res, ORDINARY_SENTINEL), reasonText: res?.reason });
    }
    h.override = null;
    expect(outcomes).toEqual(DECISION_OVERRIDES.map((o) => ({ label: o.label, ...REFUSED, reasonText: o.reason })));
  });

  it("refuses .env and .env.local like any protected path: protected_basename, no content, no variable names, no redacted flag, never opened", async () => {
    const opened = spyContentReads();
    const outcomes = [];
    for (const d of DOTENV_FILES) {
      const res = await toolOf(researchAgent(), "read_file").execute({ path: d.rel });
      outcomes.push({ rel: d.rel, ...readOutcome(res, [d.sentinel, d.name]), reasonText: res?.reason, opened: opened(d.rel) });
    }
    expect(outcomes).toEqual(DOTENV_FILES.map((d) => ({ rel: d.rel, ...REFUSED, reasonText: "protected_basename", opened: 0 })));
  });

  it("refuses a missing protected path with the policy's reason, never File not found, with a ledger entry marked error, and keeps Path traversal blocked outside the root", async () => {
    const outcomes = [];
    for (const [rel] of MISSING_PROTECTED) {
      const agent = researchAgent();
      const res = await toolOf(agent, "read_file").execute({ path: rel });
      const ledger = agent.outputSchema.parse({ ...MODEL_OUT }).budget.read_file.paths;
      outcomes.push({
        rel,
        ...readOutcome(res, []),
        reasonText: res?.reason,
        notFound: JSON.stringify(res ?? null).includes("File not found"),
        ledgerError: ledger.some((e) => e.path === rel && e.error === true),
      });
    }
    expect(outcomes).toEqual(MISSING_PROTECTED.map(([rel, reason]) => ({ rel, ...REFUSED, reasonText: reason, notFound: false, ledgerError: true })));
    // The reasons above are the policy's own answers for these names.
    expect(MISSING_PROTECTED.map(([rel]) => contentEgressDecision(root, rel)?.reason)).toEqual(MISSING_PROTECTED.map(([, reason]) => reason));
    expect(await toolOf(researchAgent(), "read_file").execute({ path: "../outside.txt" })).toEqual(TRAVERSAL_BLOCKED);
  });

  it("refuses inbox/credentials.json, inbox/server.pem, inbox/.npmrc and inbox/.env, missing and present, with the policy's reason, no content, no sentinel and a ledger entry marked error, never opened", async () => {
    const INBOX_CASES = [
      { rel: "inbox/credentials.json", reason: "protected_basename", sentinel: "QA_INBOX_SENTINEL_0_a4d2" },
      { rel: "inbox/server.pem", reason: "protected_extension", sentinel: "QA_INBOX_SENTINEL_1_a4d2" },
      { rel: "inbox/.npmrc", reason: "protected_basename", sentinel: "QA_INBOX_SENTINEL_2_a4d2" },
      { rel: "inbox/.env", reason: "protected_basename", sentinel: "QA_INBOX_SENTINEL_3_a4d2" },
    ];
    const opened = spyContentReads();
    const readAll = async (present) => {
      const rows = [];
      for (const c of INBOX_CASES) {
        const agent = researchAgent();
        const res = await toolOf(agent, "read_file").execute({ path: c.rel });
        const ledger = agent.outputSchema.parse({ ...MODEL_OUT }).budget.read_file.paths;
        rows.push({
          present,
          rel: c.rel,
          ...readOutcome(res, [c.sentinel]),
          reasonText: res?.reason,
          notFound: JSON.stringify(res ?? null).includes("File not found"),
          ledgerError: ledger.some((e) => e.path === c.rel && e.error === true),
        });
      }
      return rows;
    };
    const missing = await readAll(false);
    for (const c of INBOX_CASES) write(c.rel, `TOKEN=${c.sentinel}\n`);
    const present = await readAll(true);
    expect([...missing, ...present]).toEqual([false, true].flatMap((p) => INBOX_CASES.map((c) => ({
      present: p, rel: c.rel, ...REFUSED, reasonText: c.reason, notFound: false, ledgerError: true,
    }))));
    expect(INBOX_CASES.map((c) => c.rel).filter((rel) => opened(rel) > 0)).toEqual([]);
    // The reasons above are the policy's own answers for these names.
    expect(INBOX_CASES.map((c) => contentEgressDecision(root, c.rel)?.reason)).toEqual(INBOX_CASES.map((c) => c.reason));
  });
});
