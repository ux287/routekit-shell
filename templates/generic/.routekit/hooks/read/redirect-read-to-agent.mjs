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
    ".mcp.json",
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
  try { hookData = JSON.parse(input); } catch { process.exit(0); }
  if (shouldStandAside({ payload: hookData })) process.exit(0);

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
  if (!fs.existsSync(absolutePath)) process.exit(0);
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

main().catch((err) => {
  process.stderr.write(`Hook error: ${err.message}\n`);
  process.exit(0);
});
