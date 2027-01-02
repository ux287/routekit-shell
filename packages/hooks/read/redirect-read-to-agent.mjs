#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect Read → Research Agent
 *
 * Intercepts Read tool calls and blocks unless the file has established
 * provenance. The complete allow set is enumerated below.
 *
 * Off-rail session scope enforcement:
 *   When an active off-rail session exists (.rks/active-scope.json), reads
 *   are restricted to the session's allowedFiles. Any file outside that list
 *   is hard-denied with a redirect to the Research Governor. This prevents
 *   the off-rail escape hatch from being used as a general-purpose file reader.
 *
 * Allowed reads (the complete set — nothing else is granted here):
 * - Files in the active off-rail session's allowedFiles (step 0, checked first)
 * - runtime_paths from read-policy.yaml (infrastructure/config allowlist)
 * - Files identified by Research Agent (RAG-sourced in session state)
 * - Files explicitly mentioned by the user
 * - Files listed in the current plan's targetFiles
 * - Files this session itself wrote, within the session write-ledger TTL
 *   (WRITE_LEDGER_TTL_MS, 10 min) — read-what-you-wrote
 * - This session's own harness output (tasks / scratchpad / tool-results / images)
 * - A Read of an in-project path that does not exist yet (it discloses no content;
 *   checked after the off-rail scope step, so an off-rail session still confines it)
 *
 * Everything else routes to the Research Governor.
 * Branch membership is NOT a read grant: a file merely touched on the current
 * branch carries no provenance here and is denied like any other unprovenanced
 * project file.
 *
 * Output mechanism:
 *   Exit 0 + no output = allow (provenance established or guardrails off)
 *   Exit 0 + JSON hookSpecificOutput = deny with redirect via additionalContext
 *
 * @see backlog.feat.hook-off-rail-read-scope-enforcement
 */
import fs from "fs";
import path from "path";

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-read-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let hasValidProvenance;
try {
  ({ hasValidProvenance } = await import("../lib/session-state.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/session-state.mjs");
}
if (typeof hasValidProvenance !== "function") denyOnModuleLoadFailure("lib/session-state.mjs");
let shouldStandAside;
try {
  ({ shouldStandAside } = await import("../lib/cursor-import-stand-aside.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/cursor-import-stand-aside.mjs");
}
if (typeof shouldStandAside !== "function") denyOnModuleLoadFailure("lib/cursor-import-stand-aside.mjs");
let getProjectId, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
  isResearchAgentOutage, emitOutageFallthrough, isKeyless;
try {
  ({
    getProjectId, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
    isResearchAgentOutage, emitOutageFallthrough, isKeyless,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [getProjectId, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
    isResearchAgentOutage, emitOutageFallthrough, isKeyless].some((f) => typeof f !== "function")
  || typeof PROJECT_DIR !== "string"
) denyOnModuleLoadFailure("system/hook-output.mjs");
const POLICY_PATH = path.join(PROJECT_DIR, ".routekit", "read-policy.yaml");
const SCOPE_FILE = path.join(PROJECT_DIR, ".rks", "active-scope.json");

// Secret-bearing path names (backlog.fix.read-hooks-refuse-secret-bearing-paths). The rules and the
// matching mirror protectedPathRule in packages/mcp-rks/src/shared/content-egress-policy.mjs, which
// mirrors the Read deny rules in the shell's .claude/settings.json: case-insensitive, an NFKD fold,
// and each segment also cut at its first ":" and stripped of trailing dots and spaces. Names only, no
// file system access, so the answer never depends on whether the file exists. A path inside the
// project is judged by its project-relative form, any other path by its absolute form. A control
// character, a backslash on POSIX, or any thrown error answers true (fail closed).
const SECRET_BASENAMES = [".mcp.json", ".npmrc", ".pypirc"];
const SECRET_BASENAME_PREFIXES = [".env", ".dev.vars", "credentials"];
const SECRET_EXTENSIONS = [".pem", ".key"];
const SECRET_DIRECTORIES = ["secrets", "credentials", ".aws", ".ssh"];
const SECRET_PATH_SUFFIXES = ["config/database.yml", "config/credentials.json"];

function secretRuleMatches(segments) {
  const base = segments[segments.length - 1] || "";
  if (segments.some((s) => /~\d/.test(s))) return true;
  if (SECRET_BASENAMES.includes(base)) return true;
  if (SECRET_BASENAME_PREFIXES.some((p) => base.startsWith(p))) return true;
  if (SECRET_EXTENSIONS.some((e) => base.endsWith(e))) return true;
  if (segments.some((s) => SECRET_DIRECTORIES.includes(s))) return true;
  const joined = segments.join("/");
  return SECRET_PATH_SUFFIXES.some((x) => joined === x || joined.endsWith(`/${x}`));
}

function isSecretBearingPath(p, projectDir) {
  try {
    if (typeof p !== "string" || p === "") return false;
    if (/[\u0000-\u001f\u007f]/.test(p)) return true;
    if (path.sep === "/" && p.includes("\\")) return true;
    const root = path.resolve(projectDir);
    const abs = path.resolve(root, p);
    const rel = path.relative(root, abs);
    const outside = rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    const segments = (outside ? abs : rel).split(path.sep).filter(Boolean);
    const lower = (s) => s.toLowerCase();
    const folded = (s) => s.normalize("NFKD").replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, "").toUpperCase().toLowerCase();
    const stripped = (s) => s.split(":")[0].replace(/[. ]+$/, "");
    for (const fold of [lower, folded]) {
      const names = segments.map(fold).join("/").split("/").filter(Boolean);
      for (const candidate of [names, names.map(stripped).filter(Boolean)]) {
        if (secretRuleMatches(candidate)) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

// Which refusal isSecretBearingPath gave, for the telemetry reason and the message only: the deny
// decision is isSecretBearingPath's alone. "secret_bearing_path" is returned only when a SECRET_* list
// rule was observed to match a name of the path. secretRuleMatches also refuses a ~<digit> short-name
// alias segment, which names no secret, so here each "~" before a digit is first rewritten to "-" (no
// SECRET_* list entry holds either character, so the rewrite neither adds nor removes a list match).
// Every other refusal (a control character, a ~<digit> alias with no list match, a backslash on POSIX,
// an error thrown while judging) is "secret_check_failed_closed": the check saw no secret name, so it
// does not report one. null when isSecretBearingPath admits the path.
// @see backlog.fix.read-hooks-refuse-secret-bearing-paths
function secretRefusalReason(p, projectDir) {
  if (!isSecretBearingPath(p, projectDir)) return null;
  try {
    if (typeof p !== "string" || /[\u0000-\u001f\u007f]/.test(p)) return "secret_check_failed_closed";
    if (path.sep === "/" && p.includes("\\")) return "secret_check_failed_closed";
    const root = path.resolve(projectDir);
    const abs = path.resolve(root, p);
    const rel = path.relative(root, abs);
    const outside = rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    const segments = (outside ? abs : rel).split(path.sep).filter(Boolean);
    const lower = (s) => s.toLowerCase();
    const folded = (s) => s.normalize("NFKD").replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, "").toUpperCase().toLowerCase();
    const stripped = (s) => s.split(":")[0].replace(/[. ]+$/, "");
    for (const fold of [lower, folded]) {
      const names = segments.map(fold).join("/").split("/").filter(Boolean);
      for (const candidate of [names, names.map(stripped).filter(Boolean)]) {
        if (secretRuleMatches(candidate.map((s) => s.replace(/~(?=\d)/g, "-")))) return "secret_bearing_path";
      }
    }
    return "secret_check_failed_closed";
  } catch {
    return "secret_check_failed_closed";
  }
}

const SECRET_CHECK_FAILED_CLOSED_MESSAGE =
  "\nredirect-read-to-agent: Read denied. The path could not be checked against the secret path " +
  "rules (it holds a control character, a ~<digit> short-name alias segment such as a~1, or, on " +
  "POSIX, a backslash, or the check threw), so it is refused rather than admitted. No secret name " +
  "was matched. Retry with the path in plain form.\n\n";

const SECRET_PATH_DENY_MESSAGE =
  "\nredirect-read-to-agent: Read denied. The path names a secret-bearing file (.env*, .mcp.json, " +
  ".dev.vars*, *.pem, *.key, credentials*, .npmrc, .pypirc, config/database.yml, or a path under " +
  "secrets/, credentials/, .aws/ or .ssh/). These files are refused in every mode, and no agent reads " +
  "them for you. Ask the user for the specific non-secret value you need.\n\n";

function isFileInActiveScope(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(SCOPE_FILE, "utf8"));
    const allowed = Array.isArray(data.allowedFiles) ? data.allowedFiles : [];
    if (!allowed.length) return false;
    const abs = path.isAbsolute(filePath) ? filePath : path.resolve(PROJECT_DIR, filePath);
    return allowed.some(f => {
      const a = path.isAbsolute(f) ? f : path.resolve(PROJECT_DIR, f);
      return abs === a;
    });
  } catch { return false; }
}

function readAllowedFiles() {
  try {
    const data = JSON.parse(fs.readFileSync(SCOPE_FILE, "utf8"));
    return Array.isArray(data.allowedFiles) ? data.allowedFiles : [];
  } catch { return []; }
}

function loadRuntimePaths() {
  const defaults = [
    ".routekit/*.yaml",
    ".routekit/hooks/*",
    "package.json",
    "tsconfig.json",
    "CLAUDE.md",
    ".rks/*.yaml",
    ".rks/runs/*",
    ".rks/session/*",
    ".rks/prompts/*",
    ".rks/project.json",
    ".rks/rag/config.json",
    ".claude/*",
  ];

  try {
    if (!fs.existsSync(POLICY_PATH)) return defaults;
    const text = fs.readFileSync(POLICY_PATH, "utf8");
    const paths = [];
    let inRuntimePaths = false;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "runtime_paths:") {
        inRuntimePaths = true;
        continue;
      }
      if (inRuntimePaths) {
        if (trimmed.startsWith("- ")) {
          paths.push(trimmed.slice(2).replace(/^["']|["']$/g, ""));
        } else if (trimmed && !trimmed.startsWith("#")) {
          break;
        }
      }
    }
    return paths.length > 0 ? paths : defaults;
  } catch {
    return defaults;
  }
}

function matchesRuntimePath(relativePath, patterns) {
  for (const pattern of patterns) {
    const regex = new RegExp(
      "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*") +
      "$"
    );
    if (regex.test(relativePath)) return true;
  }
  return false;
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;

  let hookData;
  try { hookData = JSON.parse(input); } catch { denyOnRuntimeError(); }
  if (shouldStandAside({ payload: hookData })) process.exit(0);
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();

  const toolName = hookData.tool_name;
  if (toolName !== "Read") process.exit(0);

  const toolInput = hookData.tool_input || {};
  const filePath = toolInput.file_path;

  if (!filePath) {
    process.exit(0);
  }

  const absolutePath = path.isAbsolute(filePath)
    ? filePath
    : path.join(PROJECT_DIR, filePath);
  const relativePath = path.relative(PROJECT_DIR, absolutePath);

  // Secret-bearing paths are refused before every allow below: the outside-project skip, the off-rail
  // scope, the guardrails state, runtime_paths, the nonexistent-path allow, provenance and the outage
  // fallthrough. No Governor is offered, because no agent reads these files either.
  // @see backlog.fix.read-hooks-refuse-secret-bearing-paths
  // The reason and message say whether a secret name was matched or the check failed closed
  // (secretRefusalReason); the deny is the same either way.
  const secretReason = secretRefusalReason(filePath, PROJECT_DIR);
  if (secretReason !== null) {
    try {
      appendTelemetry({
        ts: new Date().toISOString(),
        hook: "redirect-read-to-agent",
        blocked: true,
        reason: secretReason,
        projectId: getProjectId(),
      });
    } catch { /* best effort: the deny below does not depend on telemetry */ }
    process.stderr.write(secretReason === "secret_bearing_path" ? SECRET_PATH_DENY_MESSAGE : SECRET_CHECK_FAILED_CLOSED_MESSAGE);
    process.exit(2);
  }

  if (relativePath.startsWith("..")) {
    process.exit(0);
  }

  const shortPath =
    relativePath.length > 80
      ? "..." + relativePath.slice(-77)
      : relativePath;

  // 0. Off-rail session scope enforcement (takes precedence over all other checks).
  //    When active-scope.json exists, only allowedFiles may be read directly.
  //    Everything else routes to the Research Governor — the off-rail escape hatch
  //    is for implementation only, not general-purpose file browsing.
  const scopeActive = fs.existsSync(SCOPE_FILE);
  if (scopeActive) {
    if (isFileInActiveScope(absolutePath)) {
      process.exit(0); // In scope — implementation read, allow
    }

    // Outside scope — hard deny + handoff to Research Governor
    const allowed = readAllowedFiles();
    const projectId = getProjectId();

    appendTelemetry({
      ts: new Date().toISOString(),
      hook: "redirect-read-to-agent",
      blocked: true,
      reason: "off-rail scope: file outside allowedFiles",
      path: relativePath,
      projectId,
    });

    denyWithRedirect(buildRedirectOutput({
      reason: `BLOCKED: "${shortPath}" is outside your off-rail session scope (allowedFiles: ${JSON.stringify(allowed)}). Route reads outside allowedFiles through the Research Governor.`,
      agent: "mcp__rks__rks_agent_research",
      agentParams: { projectId, query: `contents and purpose of ${shortPath}` },
      instructions: [
        `Call rks_governor_init({ projectId: '${projectId}', flowType: 'open' }) then rks_agent_research({ query: 'contents and purpose of ${shortPath}' }).`,
        "Research Governor reads with provenance, cites sources, and returns a trusted answer. That is the path forward.",
      ],
      project: projectId,
    }));
    return;
  }

  // 1. No active off-rail session — check global guardrails state
  if (isGuardrailsOff()) process.exit(0);

  // 2. Check runtime_paths — infrastructure files always allowed
  const runtimePaths = loadRuntimePaths();
  if (matchesRuntimePath(relativePath, runtimePaths)) {
    process.exit(0);
  }

  // 3. Check session-state provenance (RAG-sourced, user-specified, plan targets)
  // A Read of a path that does not exist yet discloses no content. Cursor issues one
  // before creating a file (backlog.fix.read-hook-nonexistent-path-create).
  try {
    fs.lstatSync(absolutePath);
  } catch (err) {
    if (err && err.code === "ENOENT") process.exit(0);
    denyOnRuntimeError();
  }
  const provenance = hasValidProvenance(relativePath);
  if (provenance.valid) {
    process.exit(0);
  }


  // 3.5 Research-Agent outage fallthrough (LAST resort, fail-closed). Positioned AFTER the off-rail
  //     scope check (step 0) and provenance (step 3): if the Research Agent is down (a FRESH infra
  //     breadcrumb), permit a BOUNDED direct READ for diagnosis instead of redirecting into the
  //     broken component. This hook only handles Read, so no write can reach here. Audit-logged.
  //     Absent/stale/malformed breadcrumb → falls through to the normal redirect below.
  const outage = isResearchAgentOutage(PROJECT_DIR);
  if (outage) {
    emitOutageFallthrough({ blockedTool: "Read", targetPath: relativePath, category: outage.category, projectDir: PROJECT_DIR });
    process.exit(0);
  }

  // 4. No provenance — block and redirect to Research Agent
  const projectId = getProjectId();

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-read-to-agent",
    blocked: true,
    reason: `Use a Governor to read files. See CLAUDE.md for the Verify pattern (max_turns: 10).`,
    path: relativePath,
    projectId,
  });

  const query = `contents and purpose of ${shortPath}`;

  // Keyless mode is MESSAGING-ONLY here, and ONLY on this generic provenance-failure redirect —
  // the off-rail deny handoff (step 0 above) is deliberately left UNCHANGED (INV-2). The read
  // decision is unchanged; with no LLM credential the Research Agent is unavailable, so point at
  // the keyless retrieval primitive.
  const instructions = isKeyless()
    ? [
        "Keyless mode (no LLM credential): the Research Agent is unavailable.",
        "Subscription route: on a machine with a Claude subscription, set RKS_SUBSCRIPTION_CREDENTIAL=1 (environment or project .env), run `claude /login` with your claude.ai account (Claude Code CLI 2.1.293 or later), and set the research agent to backend: claude-cli in .rks/agents.yaml. Starting any Governor (rks_governor_init) re-probes and restores the subscription state; with no Governor activity, hook posture falls back to keyless once the probe status file passes its TTL.",
        "Use rks_rag_query for keyless semantic retrieval over the knowledge base instead of a raw Read.",
      ]
    : [
        "Launch a Governor with the Verify pattern from CLAUDE.md.",
        "Tell the Governor which file and what information you need from it.",
      ];

  denyWithRedirect(buildRedirectOutput({
    reason: `No provenance for "${shortPath}". Discovery reads must go through the Research Agent.`,
    agent: "mcp__rks__rks_agent_research",
    agentParams: { projectId, query },
    instructions,
    project: projectId,
  }));
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nredirect-read-to-agent: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
