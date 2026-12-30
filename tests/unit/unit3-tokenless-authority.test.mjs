// backlog.fix.guardrails-off-handler-requires-session: Unit 3 ("No tokenless authority") proof.
// AC11, AC12, AC13: the admission decision, driven with the token gate armed, never lets a call with
// no _governorToken reach the handler of a tool in the authority table, and a live token passes the
// token layer. AC16: the caller set of guardrailsOn( and guardrailsAbort( is pinned. AC5, AC6: the
// off-rail build sequence in CLAUDE.md and its generated cursor rule name the real refusals. AC17, AC18: the how-to
// examples and the hook redirect texts name the session token.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  decide,
  COMMON_TOOL_NAMES,
  UNPROTECTED_TOOL_NAMES,
} from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { TOOL_TO_AGENT_MAP } from "../../packages/mcp-rks/src/server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const HANDLERS_DIR = path.join(ROOT, "packages/mcp-rks/src/server/handlers");
const SURFACE_GOLDEN = path.join(ROOT, "tests/integration/fixtures/mcp-surface.golden.json");

// AC12: the authority table is derived, never hand-listed. A registered handler is a string-literal
// registerHandler("<name>", ...) in a handler module, or registerHandler(<IDENT>, ...) where <IDENT> is imported as
// TOOL_NAME from a module that declares export const TOOL_NAME = "<name>". An identifier that cannot be resolved
// is reported, so the test fails on it instead of skipping it.
function registeredHandlerNames() {
  const names = new Set();
  const unresolved = [];
  for (const entry of fs.readdirSync(HANDLERS_DIR).filter((f) => f.endsWith(".mjs")).sort()) {
    const file = path.join(HANDLERS_DIR, entry);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/registerHandler\(\s*"([a-z][a-z0-9_]*)"/g)) names.add(m[1]);
    for (const m of src.matchAll(/registerHandler\(\s*([A-Z][A-Z0-9_]*)\s*,/g)) {
      const imported = new RegExp(`TOOL_NAME as ${m[1]}\\b[^;]*?from\\s*"([^"]+)"`).exec(src);
      const modulePath = imported ? path.resolve(path.dirname(file), imported[1]) : null;
      const declared = modulePath && fs.existsSync(modulePath)
        ? /export const TOOL_NAME = "([a-z][a-z0-9_]*)";/.exec(fs.readFileSync(modulePath, "utf8"))
        : null;
      if (declared) names.add(declared[1]);
      else unresolved.push(`${entry}:${m[1]}`);
    }
  }
  return { names: [...names].sort(), unresolved };
}

// The advertised surface: createServer() listTools(), frozen in the golden and checked against the live server by
// tests/integration/mcp-surface-characterization.test.mjs. It adds the resolver-backed rks_agent_* tools, which have
// no registerHandler call.
function advertisedToolNames() {
  return JSON.parse(fs.readFileSync(SURFACE_GOLDEN, "utf8")).tools.map((t) => t.name).sort();
}

const REGISTERED = registeredHandlerNames();
const ADVERTISED = advertisedToolNames();
// Every registered or advertised tool that a client cannot call without a Governor session token.
const AUTHORITY_TABLE = [...new Set([...REGISTERED.names, ...ADVERTISED])]
  .filter((t) => !UNPROTECTED_TOOL_NAMES.includes(t))
  .sort();

// The derived table must contain at least these: every tool that writes a note, advances a phase, opens, ships or
// discards off-rail work, or commits, pushes, merges or tags, as first listed (38), plus the six protected
// write-capable tools the first list omitted.
const NAMED_AUTHORITY_MINIMUM = [
  "rks_guardrails_off", "rks_guardrails_on", "rks_guardrails_abort", "rks_guardrails_apply_blocks",
  "rks_phase_repair", "rks_ship", "rks_story_ship", "rks_staging_pr", "rks_staging_merge",
  "rks_release", "rks_publish", "rks_promote", "rks_git_commit", "rks_git_push", "rks_git_merge",
  "rks_tag", "rks_cherry_pick", "rks_revert", "rks_reset", "rks_restore", "rks_stash",
  "rks_cycle_complete", "rks_sync_staging", "rks_checkout", "rks_branch_delete", "rks_exec",
  "rks_apply", "rks_approve", "rks_plan", "rks_refine_apply", "rks_arch_verdict",
  "dendron_create_note", "dendron_edit_note", "dendron_update_field", "dendron_update_fields",
  "dendron_mark_implemented", "dendron_rename_note", "dendron_fix_frontmatter",
  "rks_git_branch", "rks_branch_repair", "rks_resolve_conflict", "rks_project_init", "rks_inbox_review",
  "rks_agent_run",
  // backlog.fix.memory-save-requires-governor-session: rks_memory_save writes and commits a note, so it is
  // protected and the derived table must contain it.
  "rks_memory_save",
];

// The tools a client may call with no Governor session. None of them writes a note:
// backlog.fix.memory-save-requires-governor-session made rks_memory_save protected and removed it here.
const PINNED_UNPROTECTED = [
  "rks_governor_init", "rks_governor_end", "rks_guardrails_status", "rks_project_get", "rks_preflight",
  "rks_telemetry_query", "rks_telemetry_report", "rks_telemetry_export", "rks_channel_preview",
  "rks_init", "rks_interview", "rks_onboarder", "rks_templates_list",
  "rks_rag_init", "rks_rag_embed", "rks_rag_query", "rks_rag_compact", "rks_exec_abort",
];

// dendron_create_note is the one tokenless auto-route that can still write: server.mjs runs the
// verbatim helper only for a keyless-notes.<name> note on a keyless server and refuses anything else.
const KEYLESS_NOTES_ROUTE = "dendron_create_note";
// dendron_read_note and dendron_validate_schema are tokenless auto-routes that only read.
const READ_ONLY_ROUTES = ["dendron_read_note", "dendron_validate_schema"];
// rks_git_state is protected, but a tokenless gate-armed call runs its deterministic read-only handler (admission
// row session.token.tokenless-read-only). It is the one tokenless allow in the table, pinned to that rule.
const TOKENLESS_ALLOW_EXCEPTIONS = Object.freeze({ rks_git_state: "session.token.tokenless-read-only" });

const sessionInput = ({ tool, session = null, tokenPresent, tokenValid, tokenGateArmed = true, leaseRefused = false }) => ({
  tool,
  args: { projectId: "p" },
  session,
  context: { stage: "session", tokenPresent, tokenValid, tokenGateArmed, leaseRefused },
});

function listMjs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMjs(full));
    else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

// The source text of one call, from its opening parenthesis to the matching close, skipping quotes.
function callExpression(src, openAt) {
  let depth = 0;
  let quote = null;
  for (let i = openAt; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return src.slice(openAt, i + 1);
    }
  }
  return src.slice(openAt);
}

describe("Unit 3 tokenless authority (backlog.fix.guardrails-off-handler-requires-session)", () => {
  it("rks_guardrails_on and rks_guardrails_abort are protected, stay common, and a tokenless gate-armed call is refused", () => {
    const tools = ["rks_guardrails_on", "rks_guardrails_abort"];
    expect(tools.filter((t) => UNPROTECTED_TOOL_NAMES.includes(t))).toEqual([]);
    expect(tools.filter((t) => COMMON_TOOL_NAMES.includes(t))).toEqual(tools);
    const tokenless = tools.map((tool) => decide(sessionInput({ tool, tokenPresent: false, tokenValid: false })).matchedRule);
    expect(tokenless).toEqual(["session.route.tokenless", "session.route.tokenless"]);
    expect(tools.filter((t) => Object.hasOwn(TOOL_TO_AGENT_MAP, t))).toEqual([]);
    const deadToken = tools.map((tool) => decide(sessionInput({ tool, tokenPresent: true, tokenValid: false })).matchedRule);
    expect(deadToken).toEqual(["session.token.supplied-invalid", "session.token.supplied-invalid"]);
  });

  it("no authority-table tool admits a tokenless gate-armed call or routes it to a handler", () => {
    expect(REGISTERED.unresolved).toEqual([]);
    expect(REGISTERED.names.length).toBeGreaterThan(0);
    expect(ADVERTISED.length).toBeGreaterThan(0);
    expect(new Set(NAMED_AUTHORITY_MINIMUM).size).toBe(45);
    expect(NAMED_AUTHORITY_MINIMUM.filter((t) => !AUTHORITY_TABLE.includes(t))).toEqual([]);
    const exceptions = [...Object.keys(TOKENLESS_ALLOW_EXCEPTIONS), KEYLESS_NOTES_ROUTE, ...READ_ONLY_ROUTES];
    expect(exceptions.filter((t) => !AUTHORITY_TABLE.includes(t))).toEqual([]);
    const admitted = [];
    const routedToHandler = [];
    for (const tool of AUTHORITY_TABLE) {
      const d = decide(sessionInput({ tool, tokenPresent: false, tokenValid: false }));
      const namedAllow = Object.hasOwn(TOKENLESS_ALLOW_EXCEPTIONS, tool) && TOKENLESS_ALLOW_EXCEPTIONS[tool] === d.matchedRule;
      if (d.effect === "allow" && !namedAllow) admitted.push(`${tool}:${d.matchedRule}`);
      if (d.effect === "route") {
        const entry = TOOL_TO_AGENT_MAP[tool];
        const keylessNotesOnly = tool === KEYLESS_NOTES_ROUTE && entry?.directHandler === "dendron_create_note";
        if (entry && !keylessNotesOnly && !READ_ONLY_ROUTES.includes(tool)) routedToHandler.push(`${tool}:${entry.agent}`);
      }
    }
    expect(admitted).toEqual([]);
    expect(routedToHandler).toEqual([]);
    for (const [tool, rule] of Object.entries(TOKENLESS_ALLOW_EXCEPTIONS)) {
      expect(decide(sessionInput({ tool, tokenPresent: false, tokenValid: false })).matchedRule, tool).toBe(rule);
    }
  });

  it("a live session token passes the token layer for every authority-table tool", () => {
    const session = { flowType: "open", state: "init", projectId: "p" };
    const stoppedAtToken = [];
    for (const tool of AUTHORITY_TABLE) {
      const d = decide(sessionInput({ tool, session, tokenPresent: true, tokenValid: true }));
      if (d.layer === "token" || d.layer === "route") stoppedAtToken.push(`${tool}:${d.matchedRule}`);
    }
    expect(stoppedAtToken).toEqual([]);
  });

  it("UNPROTECTED_TOOL_NAMES equals the pinned tokenless list", () => {
    expect([...UNPROTECTED_TOOL_NAMES].sort()).toEqual([...PINNED_UNPROTECTED].sort());
    expect(AUTHORITY_TABLE.filter((t) => UNPROTECTED_TOOL_NAMES.includes(t))).toEqual([]);
  });
});

describe("guardrailsOn / guardrailsAbort caller ratchet", () => {
  it("the four reviewed call sites are the only callers", () => {
    const sites = [];
    for (const file of listMjs(path.join(ROOT, "packages/mcp-rks/src"))) {
      const src = fs.readFileSync(file, "utf8");
      let offset = 0;
      for (const line of src.split("\n")) {
        const trimmed = line.trim();
        const isComment = trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
        const m = /\b(guardrailsOn|guardrailsAbort)\(/.exec(line);
        const isDefinition = /export async function (guardrailsOn|guardrailsAbort)\(/.test(line);
        if (m && !isComment && !isDefinition) {
          sites.push({
            file: path.relative(ROOT, file).split(path.sep).join("/"),
            fn: m[1],
            call: callExpression(src, offset + m.index + m[1].length),
          });
        }
        offset += line.length + 1;
      }
    }
    expect(sites.map((s) => `${s.file}:${s.fn}`).sort()).toEqual([
      "packages/mcp-rks/src/server/exec.mjs:guardrailsOn",
      "packages/mcp-rks/src/server/handlers/governance.mjs:guardrailsAbort",
      "packages/mcp-rks/src/server/handlers/governance.mjs:guardrailsOn",
      "packages/mcp-rks/src/server/test-runner.mjs:guardrailsOn",
    ]);
    const handlerCalls = sites.filter((s) => s.file.endsWith("handlers/governance.mjs")).map((s) => s.call);
    expect(handlerCalls.filter((c) => c.includes("requireOffRailOwner: true") && c.includes("token: ctx.governorToken ?? null"))).toHaveLength(2);
    expect(handlerCalls.filter((c) => /\.\.\.\s*(input|cleanArgs)\s*[,})]/.test(c))).toEqual([]);
    const internalCalls = sites.filter((s) => !s.file.endsWith("handlers/governance.mjs")).map((s) => s.call);
    expect(internalCalls.filter((c) => c.includes("{ skipAutoShip: true }") && !c.includes("requireOffRailOwner"))).toHaveLength(2);
  });
});

describe("CLAUDE.md off-rail sequence names the real enforcement points", () => {
  const MANDATORY_PREFIX = "> **MANDATORY**: Steps 1 and 2 are not optional.";
  const STEP_4 = "4. `rks_guardrails_on({ projectId, _governorToken: token })`";
  const ABORT_CALL = "rks_guardrails_abort({ projectId, _governorToken: token })";
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

  it("the MANDATORY paragraph and step 4 name the real refusals", () => {
    const claude = read("CLAUDE.md");
    expect(claude).not.toContain("enforce-guardrails-off-requires-session");
    const paragraph = claude.split("\n").find((l) => l.startsWith(MANDATORY_PREFIX)) ?? "";
    expect(paragraph).toContain("governor_token_required");
    expect(paragraph).toContain("problemId_required");
    expect(paragraph).toContain("guardrails-audit.mjs");
    expect(claude).toContain(STEP_4);
    expect(claude).toContain(ABORT_CALL);
  });

  it("the cursor rule is regenerated and sync-cursor-rules --check exits 0", () => {
    const claude = read("CLAUDE.md");
    const mdc = read(".cursor/rules/rks-shell-dispatcher.mdc");
    const paragraph = claude.split("\n").find((l) => l.startsWith(MANDATORY_PREFIX)) ?? "";
    expect(mdc).not.toContain("enforce-guardrails-off-requires-session");
    expect(paragraph).toContain("governor_token_required");
    expect(mdc).toContain(paragraph);
    expect(mdc).toContain(STEP_4);
    const res = spawnSync(process.execPath, [path.join(ROOT, "scripts/sync-cursor-rules.mjs"), "--check"], { cwd: ROOT, encoding: "utf8", timeout: 15_000 });
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
  });
});

describe("the how-to examples and hook redirect texts pass the session token (AC17, AC18)", () => {
  const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  // The text from a call example's opening line up to the next line that is a lone closing brace.
  const example = (md, opener) => {
    const at = md.indexOf(opener);
    return at === -1 ? "" : md.slice(at, md.indexOf("\n}", at));
  };
  const HOW_TOS = ["notes/how-to.rks.md", "templates/base/notes/how-to.rks.md"];

  it("the shell and child how-to examples pass problemId and the token to rks_guardrails_off and the token to rks_guardrails_on", () => {
    const seen = HOW_TOS.map((rel) => {
      const md = readRel(rel);
      const off = example(md, "rks_guardrails_off {");
      const on = example(md, "rks_guardrails_on {");
      return { rel, offProblemId: off.includes('"problemId"'), offToken: off.includes('"_governorToken"'), onToken: on.includes('"_governorToken"') };
    });
    expect(seen).toEqual(HOW_TOS.map((rel) => ({ rel, offProblemId: true, offToken: true, onToken: true })));
  });

  it("every copy of the two hooks names the session token wherever it tells the caller to call an off-rail lifecycle tool", () => {
    const OWNER = "_governorToken of the session that called rks_guardrails_off";
    const COPIES = ["packages/hooks", ".routekit/hooks", "templates/generic/.routekit/hooks"];
    const count = (src, needle) => src.split(needle).length - 1;
    const seen = COPIES.map((dir) => {
      const git = readRel(`${dir}/system/block-git-during-off-rail.mjs`);
      const scope = readRel(`${dir}/system/enforce-targetfile-scope.mjs`);
      return {
        dir,
        gitOwner: count(git, OWNER),
        gitSame: count(git, "with the same projectId and _governorToken"),
        scopeOwner: count(scope, `rks_guardrails_abort, passing the ${OWNER}.`),
        scopeOld: count(scope, "end the session with rks_guardrails_on or rks_guardrails_abort.\\n"),
        scopeOffExample: count(scope, '_governorToken: "<the token from rks_governor_init>"'),
      };
    });
    expect(seen).toEqual(COPIES.map((dir) => ({ dir, gitOwner: 3, gitSame: 2, scopeOwner: 2, scopeOld: 0, scopeOffExample: 1 })));
  });
});
