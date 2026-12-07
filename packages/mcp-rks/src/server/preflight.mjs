/**
 * MCP Tool Preflight Validation
 *
 * Runs configurable checks before MCP tool execution.
 * Mirrors hook-level enforcement for tools that bypass Claude Code hooks.
 */
import fs from "fs";
import crypto from "node:crypto";
import path from "path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "url";
import { getCurrentBranch, isWorkingTreeClean, hasGitRepo } from "../utils/git.mjs";
import { loadSkillsManifest, findMissingSkills, partitionMissingSkills } from "../shared/skills-manifest.mjs";
import {
  PRE_COMMIT_MARKER,
  HOOK_REL,
  OVERRIDE_ENV,
  RKS_TOOLS_SCANNER_NAMES,
  findGitleaksOnPath,
  isExecutableFile,
  resolveCoreHooksPath,
  rksToolsDirFromCommonDir,
} from "../shared/secret-scan-constants.mjs";
import { loadContext } from "./project.mjs";
import { getTelemetryCollector } from "@routekit/telemetry/collector";
import {
  hasAnthropicApiKey,
  subscriptionFixHint,
  SUBSCRIPTION_CAPABLE_AGENTS,
} from "../llm/claude-cli/subscription-status.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Read the rks release version from the SHELL's root package.json, off disk, right now.
 *
 * Always `__dirname`-relative — NEVER `projectRoot`. A child project has its own package.json with
 * its own app version, and comparing the shell's version to a child app's version would fire the
 * stale-server check on every child, forever.
 */
export function readDiskRksVersion() {
  try {
    const pkgPath = path.resolve(__dirname, "../../../../package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return pkg.version || null;
  } catch {
    return null;
  }
}

/**
 * backlog.fix.clean-machine-honesty: THE VERSION THE RUNNING CODE ACTUALLY CAME FROM.
 *
 * Captured ONCE, at module load. This module is imported exactly once, statically (server.mjs), and
 * nothing dynamically re-imports it — so this constant is pinned to the code the MCP server is
 * actually executing, and it cannot drift out from under the checks that sit beside it.
 *
 * That distinction is the whole point. `readDiskRksVersion()` re-reads package.json on every call,
 * but the CHECK CODE is loaded once at server start. After `git checkout <newtag>` without a server
 * restart, the two disagree — and preflight was reporting the DISK version next to a MEMORY-derived
 * checks list. On a real clean machine it announced `rksVersion: 0.27.2` while `core_skills` — a
 * check that only exists in 0.27.2 — was absent from the checks array. The version field was telling
 * the truth about the wrong thing.
 *
 * A health oracle that certifies a version it is not running is the same bug as one that certifies
 * skills it never looked at: it ENDS the investigation with a false answer. A UAT round was spent
 * chasing that ghost.
 */
export const LOADED_RKS_VERSION = readDiskRksVersion();

/**
 * Back-compat: the version rks is RUNNING. Callers want the honest answer, which is the loaded one.
 */
export function readRksVersion() {
  return LOADED_RKS_VERSION;
}

/**
 * Per-tool preflight check configuration.
 * Each tool maps to an array of check names to run.
 */
const TOOL_CHECKS = {
  rks_plan:          ["branch", "story_exists"],
  rks_exec:          ["branch"],
  rks_apply:         ["branch"],
  rks_staging_merge: ["branch"],
  rks_staging_pr:    ["branch", "base_branch"],
  rks_story_ship:    ["branch"],
  rks_release:       ["release_ready"],
};

/**
 * Run preflight checks for a given tool invocation.
 *
 * @param {string} toolName - MCP tool name (e.g., "rks_plan")
 * @param {Object} args - Tool arguments
 * @returns {{ ok: boolean, errors: Array<{check: string, message: string}>, warnings: Array<{check: string, message: string}> }}
 */
export async function runPreflight(toolName, args) {
  // Allow smoke tests and CI to skip preflight checks
  if (process.env.RKS_SKIP_PREFLIGHT) {
    return { ok: true, rksVersion: readRksVersion(), errors: [], warnings: [] };
  }

  const checks = TOOL_CHECKS[toolName];
  if (!checks || checks.length === 0) {
    return { ok: true, rksVersion: readRksVersion(), errors: [], warnings: [] };
  }

  const errors = [];
  const warnings = [];
  const projectId = args?.projectId;

  let context = null;
  let projectRoot = null;

  if (projectId) {
    try {
      context = await loadContext(projectId);
      projectRoot = context?.record?.root;
    } catch (e) {
      // Can't load context — skip checks that need it
    }
  }

  for (const check of checks) {
    switch (check) {
      case "branch": {
        if (!projectRoot || !hasGitRepo(projectRoot)) break;
        try {
          const baseBranch = context?.projectJson?.baseBranch || "staging";
          const currentBranch = getCurrentBranch(projectRoot, { throwOnError: false });
          // rks_plan and rks_exec should run from base branch
          if (["rks_plan", "rks_exec", "rks_apply"].includes(toolName)) {
            if (currentBranch && currentBranch !== baseBranch && !currentBranch.startsWith("rks/")) {
              errors.push({
                check: "branch",
                message: `${toolName} should run from "${baseBranch}" branch, currently on "${currentBranch}"`
              });
            }
          }
          // rks_staging_merge should run from staging or the rks/* branch being merged
          if (toolName === "rks_staging_merge" && currentBranch !== baseBranch) {
            warnings.push({
              check: "branch",
              message: `${toolName} typically runs from "${baseBranch}", currently on "${currentBranch}"`
            });
          }
        } catch (e) { /* non-fatal */ }
        break;
      }

      case "base_branch": {
        if (!projectRoot) break;
        const targetBranch = args?.targetBranch;
        if (!targetBranch) break; // Will be resolved from config by handler
        try {
          const { isProductionBranch } = await import("./branch-protection.mjs");
          if (isProductionBranch(projectRoot, targetBranch)) {
            const { getBranchConfig } = await import("./project.mjs");
            const branchConfig = getBranchConfig(context?.record || {}, context?.projectJson);
            errors.push({
              check: "base_branch",
              message: `PRs must not target "${targetBranch}" (production). Use rks_release to promote "${branchConfig.integration}" → "${branchConfig.production}".`
            });
          }
        } catch (e) { /* non-fatal */ }
        break;
      }

      case "release_ready": {
        if (!projectRoot) break;
        try {
          const currentBranch = getCurrentBranch(projectRoot, { throwOnError: false });
          if (currentBranch && currentBranch !== "staging") {
            errors.push({
              check: "release_ready",
              message: `rks_release must run from "staging", currently on "${currentBranch}"`
            });
          }
        } catch (e) { /* non-fatal */ }
        break;
      }

      case "story_exists": {
        if (!projectRoot) break;
        const problemId = args?.problemId;
        if (problemId) {
          try {
            const { resolveNotesDir } = await import("../dendron.mjs");
            const notesDir = resolveNotesDir(projectRoot);
            const fs = await import("fs");
            const path = await import("path");
            const storyPath = path.join(notesDir, `${problemId}.md`);
            if (!fs.existsSync(storyPath)) {
              errors.push({
                check: "story_exists",
                message: `Backlog story "${problemId}" not found at ${storyPath}`
              });
            }
          } catch (e) { /* non-fatal */ }
        }
        break;
      }
    }
  }

  // Emit telemetry
  try {
    const collector = getTelemetryCollector();
    collector.emit("preflight.mcp_tool", projectId || "unknown", {
      tool: toolName,
      checksRun: checks,
      errorCount: errors.length,
      warningCount: warnings.length,
      passed: errors.length === 0,
      failures: errors,
    });
  } catch (e) { /* telemetry is best-effort */ }

  return {
    ok: errors.length === 0,
    // The version we are RUNNING (module-load), and the version on DISK. Reporting only one of these
    // is what let preflight certify a version whose code was not loaded.
    rksVersion: LOADED_RKS_VERSION,
    diskRksVersion: readDiskRksVersion(),
    errors,
    warnings,
  };
}

/**
 * Check if a tool has preflight checks configured.
 */
export function hasPreflightChecks(toolName) {
  return !!(TOOL_CHECKS[toolName] && TOOL_CHECKS[toolName].length > 0);
}

/**
 * Keyless-RAG preflight messaging (pure, unit-drivable — no I/O).
 *
 * The RAG retrieval path is fully keyless (local ONNX embedder + LanceDB vector search); only
 * answer synthesis and governed workflows need an LLM credential. When the RAG index is
 * initialized but no key is present, preflight must NOT imply RAG is dead — retrieval still works.
 * Returns the message/hint to surface on the `api_key` check for that state; returns nulls
 * otherwise, so the caller falls back to the plain "set your key" hint.
 *
 * Extracted here (mirroring checkGitReadiness) because the inline rks_preflight handler in the
 * >1000-SLOC server.mjs is not unit-drivable (unit-tier-purity Rule B) and source-slice pinning is
 * banned; this is the behavioral seam the AC2 unit test drives.
 *
 * @param {{ ragInitialized: boolean, hasApiKey: boolean }} state
 * @returns {{ message: string|null, hint: string|null }}
 */
export function ragKeylessPreflightMessage({ ragInitialized, hasApiKey } = {}) {
  if (ragInitialized && !hasApiKey) {
    return {
      message: "RAG retrieval available (keyless)",
      hint:
        "RAG retrieval works without a key (local embedder + LanceDB). " +
        "Answer synthesis and governed workflows require ANTHROPIC_API_KEY.",
    };
  }
  return { message: null, hint: null };
}

// Probe reasons that mean the login is known not to be ready (row 5). Any other non-ready
// state reads as "could not be confirmed" (row 6).
const KNOWN_NOT_READY_REASONS = new Set(["binary_not_found", "version_too_old", "not_subscription_auth"]);
const OPTIONAL_FLOW = "external-research";

function isSubscriptionCapableAgent(name) {
  const agents = SUBSCRIPTION_CAPABLE_AGENTS;
  if (agents instanceof Set || agents instanceof Map) return agents.has(name);
  if (Array.isArray(agents)) return agents.includes(name);
  return !!agents && typeof agents === "object" && Object.prototype.hasOwnProperty.call(agents, name);
}

function isCapabilitiesMap(caps) {
  return !!caps && typeof caps === "object" && !Array.isArray(caps) && Object.keys(caps).length > 0;
}

function blockerOf(entry) {
  return entry && typeof entry === "object" && entry.blocked ? entry.blocked : null;
}

// "Blocked hint": each different blocker once, in first-seen order. Known subscription agents get
// the backend sentence; any other blocker is named in "Blocked by: ...".
function blockedHint(blockedFlows) {
  const blockers = [...new Set(blockedFlows.map((f) => f.blockedBy))];
  const known = blockers.filter(isSubscriptionCapableAgent);
  const unknown = blockers.filter((b) => !isSubscriptionCapableAgent(b));
  const parts = [];
  if (known.length) {
    parts.push(`Set backend: claude-cli in .rks/agents.yaml for: ${known.join(", ")}. Check that no backend environment variable overrides it.`);
  }
  if (unknown.length) parts.push(`Blocked by: ${unknown.join(", ")}`);
  return parts.join(" ");
}

/**
 * Build rks_preflight's `api_key` check from the credential resolveInitCredential resolved
 * (backlog.fix.preflight-credential-check-subscription-aware), so preflight and
 * rks_governor_init agree about the same machine. Pure: reads only the arguments, and from
 * `env` only the API key and ROUTEKIT_LLM_MODEL. Rows refer to the story's state table; row 11
 * (resolution failed) is checked first, then the first matching row wins.
 *
 * @param {{ resolution?: object|null, error?: string|null, hasProject?: boolean, ragInitialized?: boolean, env?: object }} input
 * @returns {object} the `api_key` check
 */
export function buildCredentialCheck({ resolution = null, error = null, hasProject = false, ragInitialized = false, env = {} } = {}) {
  const name = "api_key";

  // Row 11: the call threw, or its result carries an error.
  const failure = error || resolution?.error;
  if (failure) {
    const msg = String(failure);
    return {
      name, passed: false, credential: "none", detail: "Credential could not be checked", error: msg,
      hint: `Credential resolution failed: ${msg}. Fix the error, then run rks_preflight again.`,
    };
  }

  // Row 1: a non-blank ANTHROPIC_API_KEY.
  if (hasAnthropicApiKey(env)) {
    return { name, passed: true, credential: "api", detail: null, hint: null };
  }

  const credential = resolution?.credential;

  // Row 2: an API key is set, but not ANTHROPIC_API_KEY (OPENAI_API_KEY only).
  if (credential === "api") {
    return {
      name, passed: false, credential: "api",
      detail: "OPENAI_API_KEY is set, but this check needs ANTHROPIC_API_KEY",
      hint: "Set ANTHROPIC_API_KEY in .env",
    };
  }

  // Row 3: no key and no project record.
  if (!hasProject) {
    return {
      name, passed: false, credential: "none", detail: null,
      hint: "Run rks_init first. The subscription opt-in can be checked only for an attached project.",
    };
  }

  // Row 4: no key, opt-in off: today's result.
  if (credential === "none") {
    const keyless = ragKeylessPreflightMessage({ ragInitialized: !!ragInitialized, hasApiKey: false });
    return { name, passed: false, credential: "none", detail: keyless.message, hint: keyless.hint || "Set ANTHROPIC_API_KEY in .env" };
  }

  // Row 10: any credential value this table does not know.
  if (credential !== "subscription") {
    return {
      name, passed: false, credential: credential ?? "unknown", detail: "Unrecognized credential state",
      hint: "Credential state not recognized. Restart the MCP server and run rks_preflight again.",
    };
  }

  // Rows 5 to 9: the subscription branch.
  const caps = resolution.capabilities;
  const capsKnown = isCapabilitiesMap(caps);
  const blockedFlows = capsKnown
    ? Object.entries(caps).filter(([, v]) => blockerOf(v)).map(([flow, v]) => ({ flow, blockedBy: blockerOf(v) }))
    : null;
  const ready = resolution.subscription?.ready === true;
  const reason = resolution.subscription?.reason ?? null;
  const base = { name, credential: "subscription", ready, reason, blockedFlows };

  if (!ready) {
    // Row 5 (known not ready) or row 6 (could not be confirmed).
    const detail = KNOWN_NOT_READY_REASONS.has(reason)
      ? `Claude subscription not ready (${reason})`
      : `Claude subscription could not be confirmed (${reason ?? "unknown"})`;
    return { ...base, passed: false, detail, hint: subscriptionFixHint({ probeReason: reason }) };
  }

  // Row 7: the capabilities map is missing.
  if (!capsKnown) {
    return {
      ...base, passed: false,
      detail: "Claude subscription ready, but blocked: capabilities unknown",
      hint: "Flow admission could not be checked. Run rks_preflight again.",
    };
  }

  // Row 7: a required flow is blocked.
  if (blockedFlows.some((f) => f.flow !== OPTIONAL_FLOW)) {
    return {
      ...base, passed: false,
      detail: `Claude subscription ready, but blocked: ${blockedFlows.map((f) => f.flow).join(", ")}`,
      hint: blockedHint(blockedFlows),
    };
  }

  // Rows 8 and 9 pass. Two notes may be added to the hint without changing `passed`.
  const notes = [];
  if (blockedFlows.length) notes.push(blockedHint(blockedFlows));
  if (!blockerOf(caps["build-onrail"]) && caps["build-onrail"] !== undefined && !env?.ROUTEKIT_LLM_MODEL) {
    notes.push("On-rail Build also needs ROUTEKIT_LLM_MODEL.");
  }
  if (resolution.statusFile && resolution.statusFile.ok === false) {
    notes.push(`Hooks may still report keyless: .rks/state/llm-backend.json could not be written (${resolution.statusFile.error ?? "unknown error"}).`);
  }
  return {
    ...base, passed: true,
    detail: blockedFlows.length ? "Claude subscription ready; optional external-research is blocked" : "Claude subscription ready",
    hint: notes.length ? notes.join(" ") : null,
  };
}

/**
 * Placeholder-remote tokens. A remote URL containing any of these is a template
 * stand-in, not a real repo (e.g. the hint string rks_preflight itself emits:
 * "git remote add origin https://github.com/YOUR-ORG/YOUR-REPO.git").
 */
const PLACEHOLDER_REMOTE_TOKENS = ["YOUR-ORG", "YOUR-REPO", "YOUR_ORG", "YOUR_REPO"];

export function isPlaceholderRemote(url) {
  if (!url || typeof url !== "string") return false;
  const upper = url.toUpperCase();
  return PLACEHOLDER_REMOTE_TOKENS.some((tok) => upper.includes(tok));
}

/**
 * Push-disabled sentinel. Public-mirror clones (e.g. routekit-shell-core cloned from the
 * read-only upstream) have their push URL deliberately set to the literal `no_push` by
 * scripts/setup.mjs so an accidental push can't reach the upstream. Such a clone is NOT a valid
 * push target — github_remote must report it as not-ready (not a green public-upstream URL).
 */
const NO_PUSH_SENTINEL = "no_push";

export function isNoPushRemote(url) {
  return typeof url === "string" && url.trim().toLowerCase() === NO_PUSH_SENTINEL;
}

/**
 * backlog.fix.child-prompt-drift-check-preflight-and-doctor: the SHELL root, resolved
 * `__dirname`-relative (same rule as readDiskRksVersion) — never `projectRoot`.
 */
const SHELL_ROOT = path.resolve(__dirname, "../../../..");

/** The prompt files rks owns in a child: the same filter sync.mjs and bootstrap.mjs deliver with. */
const OWNED_PROMPT_RE = /^(governor|agent)-.*\.md$/;

function sameDir(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/**
 * Build the `prompt_drift` row: per-file content hashes of the shell's `governor-*.md` and
 * `agent-*.md` against `<projectRoot>/.rks/prompts`. Freshness comes from content alone — never
 * from the child's `rksVersion` stamp, which sync advances regardless of what it delivered.
 *
 * Not applicable (a distinct marker, `passed: null`) when projectRoot IS the shell, when the
 * shell has no `.rks/prompts` (ENOENT only), or when it holds no governor/agent prompt.
 * rks_preflight treats that row as neutral. Any other listing error fails the row.
 */
export function buildPromptDriftCheck({ projectRoot, shellRoot }) {
  const notApplicable = (detail) => ({
    name: "prompt_drift",
    passed: null,
    notApplicable: true,
    detail,
    hint: `Prompt drift was not checked: ${detail}.`,
  });
  if (sameDir(projectRoot, shellRoot)) {
    return notApplicable("not applicable: this project is the rks shell itself");
  }
  const shellPrompts = path.join(shellRoot, ".rks", "prompts");
  const childPrompts = path.join(projectRoot, ".rks", "prompts");
  let shellFiles;
  try {
    shellFiles = fs.readdirSync(shellPrompts, { withFileTypes: true })
      .filter((e) => e.isFile() && OWNED_PROMPT_RE.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    // backlog.fix.prompt-drift-check-honest-errors-and-scope: only an ABSENT shell prompts
    // directory is "not applicable". Any other error (EACCES, ENOTDIR, EIO, ...) means drift was
    // never checked, so the row fails — it must never read as neutral in the rks_preflight aggregate.
    if (err?.code === "ENOENT") {
      return notApplicable(`not applicable: the shell has no readable .rks/prompts (${shellPrompts})`);
    }
    return {
      name: "prompt_drift",
      passed: false,
      drifted: [],
      missing: [],
      detail: `the shell's .rks/prompts could not be listed: ${err?.message || String(err)}`,
      hint: `Prompt drift was NOT checked: ${shellPrompts} could not be read. Fix the read error, then re-run preflight.`,
    };
  }
  if (shellFiles.length === 0) {
    // Nothing to compare: an empty source set is never a pass.
    return notApplicable(`not applicable: the shell's .rks/prompts (${shellPrompts}) holds no governor-*.md or agent-*.md`);
  }
  const drifted = [];
  const missing = [];
  try {
    for (const file of shellFiles) {
      const childFile = path.join(childPrompts, file);
      if (!fs.existsSync(childFile)) missing.push(file);
      else if (sha256File(childFile) !== sha256File(path.join(shellPrompts, file))) drifted.push(file);
    }
  } catch (err) {
    return {
      name: "prompt_drift",
      passed: false,
      drifted,
      missing,
      detail: `prompt comparison failed: ${err?.message || String(err)}`,
      hint: `Could not compare ${childPrompts} with the shell's prompts. Fix the read error, then re-run preflight.`,
    };
  }
  const passed = drifted.length === 0 && missing.length === 0;
  const parts = [];
  if (drifted.length) parts.push(`drifted: ${drifted.join(", ")}`);
  if (missing.length) parts.push(`missing: ${missing.join(", ")}`);
  return {
    name: "prompt_drift",
    passed,
    drifted,
    missing,
    detail: passed ? `${shellFiles.length} governor/agent prompt(s) identical to the shell` : parts.join("; "),
    hint: passed
      ? null
      : `This project's .rks/prompts differ from the rks shell's (${parts.join("; ")}), so its Governors and agents ` +
        `run outdated instructions. Refresh them from the shell: \`routekit project sync --id <project-id>\` ` +
        `(or \`routekit doctor\`). Differing agent-*.md files are backed up under .rks/.backup/ before overwrite.`,
  };
}

/**
 * The build-ready / ship-ready git precondition set. Each entry validates VALIDITY,
 * not mere presence, so a green result means actually-ready:
 *  - baseline_commit: the repo has at least one commit (HEAD resolves)
 *  - working_branch:  the configured working branch is the one checked out
 *  - github_remote:   origin is real (not a YOUR-ORG/YOUR-REPO placeholder) AND reachable
 *
 * Returns an array of { name, passed, detail?, hint } check objects, shaped to be
 * pushed directly into the rks_preflight handler's `checks` list. Each failing
 * check carries an actionable hint naming the missing precondition and its fix.
 *
 * Reachability uses `git ls-remote` against the configured origin; placeholder
 * remotes are rejected BEFORE any probe (so a placeholder never causes a network
 * hang). Tests exercise reachability offline via local bare-repo paths.
 *
 * @param {object} args
 * @param {string} args.projectRoot
 * @param {object} [args.projectJson] - parsed .rks/project.json (for branches.working)
 * @param {number} [args.timeoutMs]
 * @param {string} [args.shellRootOverride] - shell root for the prompt_drift row; witnesses only
 */
export function checkGitReadiness({ projectRoot, projectJson, timeoutMs = 15_000, diskVersionOverride, shellRootOverride } = {}) {
  const checks = [];

  // server_freshness — is the code we are running the code that is on disk?
  //
  // Emitted BEFORE the non-git early return below: a stale server is stale regardless of whether the
  // project happens to be a git repo, and hiding the one check that explains why nothing else makes
  // sense would be its own small betrayal.
  //
  // `diskVersionOverride` exists ONLY so a witness can construct divergence. Divergence must NEVER be
  // constructed by pointing this at `projectRoot` — see readDiskRksVersion.
  const diskVersion = diskVersionOverride !== undefined ? diskVersionOverride : readDiskRksVersion();
  const stale = Boolean(LOADED_RKS_VERSION && diskVersion && LOADED_RKS_VERSION !== diskVersion);
  checks.push({
    name: "server_freshness",
    passed: !stale,
    detail: stale ? `running ${LOADED_RKS_VERSION}, on disk ${diskVersion}` : LOADED_RKS_VERSION || "unknown",
    hint: stale
      ? `The MCP server is RUNNING version ${LOADED_RKS_VERSION} but the checkout on disk is ${diskVersion}. ` +
        `Node loaded the old code at startup and a git checkout does not change that — every other check ` +
        `below is reporting on the OLD code. Restart the MCP server (reload your editor window), then re-run preflight.`
      : null,
  });

  // prompt_drift — backlog.fix.child-prompt-drift-check-preflight-and-doctor. server_freshness
  // compares the server with the SHELL's disk, so it cannot see a CHILD running stale prompts.
  // Like server_freshness, emitted before the non-git early return: stale prompts are stale
  // whether or not the project is a git repo. `shellRootOverride` mirrors diskVersionOverride: it
  // exists ONLY so a witness can construct divergence without pointing at `projectRoot`.
  if (projectRoot) {
    checks.push(buildPromptDriftCheck({
      projectRoot,
      shellRoot: shellRootOverride !== undefined ? shellRootOverride : SHELL_ROOT,
    }));
  }

  if (!projectRoot || !hasGitRepo(projectRoot)) {
    checks.push({
      name: "git_repo",
      passed: false,
      hint: "Not a git repository — run `routekit project init` (which now bootstraps git) or `git init`",
    });
    return checks;
  }

  // baseline_commit — at least one commit (HEAD resolves)
  let hasCommit = false;
  try {
    const r = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
    hasCommit = r.status === 0;
  } catch { /* non-fatal */ }
  checks.push({
    name: "baseline_commit",
    passed: hasCommit,
    hint: hasCommit ? null : "No commits yet — create a baseline commit: `git add -A && git commit -m \"baseline\"`",
  });

  // working_branch — configured working branch is checked out
  //
  // backlog.fix.shell-self-sync-skill-wipe-health-gate: `git rev-parse --abbrev-ref HEAD` SUCCEEDS on
  // a detached HEAD and returns the literal string "HEAD". So the old `!!currentBranch` fallback —
  // used when no working branch is configured — was TRUE for a detached HEAD, and preflight reported
  // a tag-pinned clone as healthy. That is exactly the state the README's "pin to a tag for
  // stability" advice puts you in, and it is the state the clean-machine UAT box was in. Detached is
  // never healthy: rks ships work on branches, and a commit made here belongs to no branch.
  const workingBranch = projectJson?.branches?.working || projectJson?.baseBranch || null;
  let currentBranch = null;
  try { currentBranch = getCurrentBranch(projectRoot, { throwOnError: false }); } catch { /* non-fatal */ }
  const detachedHead = currentBranch === "HEAD";
  const onWorking = detachedHead
    ? false
    : workingBranch
      ? currentBranch === workingBranch
      : !!currentBranch;
  checks.push({
    name: "working_branch",
    passed: !!onWorking,
    detail: detachedHead ? "detached HEAD" : currentBranch || null,
    hint: onWorking
      ? null
      : detachedHead
        ? `HEAD is detached — you are on a commit, not a branch, so nothing you commit here will be on any branch. ` +
          `Land on one: \`git checkout ${workingBranch || "staging"}\`. ` +
          `(Pinning to a tag detaches HEAD — that is expected, but you cannot develop from it.)`
        : workingBranch
          ? `Checkout the working branch: \`git checkout ${workingBranch}\` (currently on "${currentBranch || "<none>"}")`
          : "No branch is checked out — create a baseline commit and check out a working branch",
  });

  // core_skills — the skills the manifest declares are actually on disk.
  //
  // backlog.fix.shell-self-sync-skill-wipe-health-gate: THE CHECK THAT WASN'T THERE. A clean-machine
  // UAT lost all 17 distributable skills to a self-sync, and preflight — running constantly, and the
  // one thing the user asks when something feels wrong — reported 7/7 green the entire time. Every
  // check passed because not one of them looked at the skills. rks with no skills has no /build, no
  // /ship, no /research: the Dispatcher cannot route anything. A health oracle that certifies a
  // corpse is worse than no oracle, because it ends the investigation.
  //
  // Manifest-driven on purpose: a hardcoded list here would be a second copy of the list in sync.mjs,
  // free to drift from it and from disk. .routekit/skills-manifest.json is the one source of truth,
  // and skills-manifest-coverage.test.mjs holds it to the filesystem in both directions.
  const skillsManifest = loadSkillsManifest(projectRoot);
  let skillsPassed = false;
  let skillsHint = null;
  let skillsDetail = null;
  if (!skillsManifest.ok && skillsManifest.reason === "manifest_missing") {
    // backlog.fix.preflight-core-skills-greens-unreadable-manifest: a MISSING manifest is excused only
    // when this tree never had one. A manifest TRACKED in HEAD but absent from the worktree is the
    // skill-wipe signature (a wipe that removes .routekit/ takes the manifest with it), so it reds.
    // The probe runs only on this arm, so a healthy tree pays nothing. When git ANSWERS "not tracked"
    // (including an unborn HEAD, where it exits non-zero with no r.error) the tree is a pre-manifest
    // child. When the probe could NOT run (spawnSync threw, r.error is set, e.g. ETIMEDOUT or ENOENT,
    // or r.status is null) the check still fails toward the legitimate case, but it records the probe
    // error and reports it in detail and hint, so that outcome is never byte-identical to an answer.
    let manifestTrackedInHead = false;
    let probeError = null;
    try {
      const r = spawnSync("git", ["cat-file", "-e", "HEAD:./.routekit/skills-manifest.json"], { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
      if (r.error) {
        probeError = r.error.code ? `${r.error.code}: ${r.error.message}` : String(r.error.message ?? r.error);
      } else if (r.status === null) {
        probeError = `git exited without a status (signal ${r.signal ?? "unknown"})`;
      } else {
        manifestTrackedInHead = r.status === 0;
      }
    } catch (err) {
      probeError = err && err.message ? String(err.message) : String(err);
    }
    if (manifestTrackedInHead) {
      skillsPassed = false;
      skillsDetail = `manifest deleted from the worktree but tracked in HEAD (${skillsManifest.reason})`;
      skillsHint =
        `The skills manifest ${skillsManifest.path} is tracked in HEAD but missing from the worktree — the ` +
        `signature of a skill wipe, so core_skills could NOT be checked. Restore it from git: ` +
        `\`git checkout HEAD -- .routekit/skills-manifest.json\`, then re-run preflight.`;
    } else if (probeError) {
      // The tracked-in-HEAD question went unanswered. Fail toward the legitimate case (non-fatal), but
      // say so and name the error, rather than reporting the same output as an observed "untracked".
      skillsPassed = true;
      skillsDetail = `no manifest (${skillsManifest.reason}); tracked-in-HEAD probe could not run (${probeError})`;
      skillsHint =
        `The git probe that checks whether ${skillsManifest.path} is tracked in HEAD could not run ` +
        `(${probeError}), so a manifest deleted from the worktree (the signature of a skill wipe) could NOT ` +
        `be ruled out, and core_skills was not checked. If .routekit/skills-manifest.json is tracked in git, ` +
        `restore it with \`git checkout HEAD -- .routekit/skills-manifest.json\`, then re-run preflight.`;
    } else {
      // A child scaffolded before the manifest shipped legitimately has none. Don't fail it — but say
      // so, rather than reporting green on something that was never checked.
      skillsPassed = true;
      skillsDetail = `no manifest (${skillsManifest.reason})`;
    }
  } else if (!skillsManifest.ok) {
    // manifest_unparseable / manifest_malformed: the manifest EXISTS and cannot be read. No tree is
    // legitimately in this state, and every skill could be gone behind it, so it is never a pass.
    skillsPassed = false;
    skillsDetail = `manifest could not be read (${skillsManifest.reason})`;
    skillsHint =
      `The skills manifest ${skillsManifest.path} could not be read` +
      (skillsManifest.error ? ` (${skillsManifest.error})` : "") +
      `, so core_skills could NOT be checked. Restore it from git ` +
      `(\`git checkout HEAD -- .routekit/skills-manifest.json\`) or repair it by hand, then re-run preflight.`;
  } else {
    const expected = skillsManifest.distributable;
    // A skill excluded from THIS distribution is not a deficit. Only a genuinely absent skill reds.
    // See partitionMissingSkills: the discriminator is the companion path, so a real skill wipe —
    // which leaves the companion package standing — still classifies as genuinely missing.
    const { genuinelyMissing, notDistributed } = partitionMissingSkills(
      projectRoot,
      expected,
      skillsManifest.notPublished,
    );
    skillsPassed = genuinelyMissing.length === 0;
    // Count against what this distribution is actually expected to carry, so a clean public-mirror
    // clone reads as whole instead of "17/18". A deficit fraction is what sent a clean-machine UAT
    // hunting for a fault that did not exist.
    const distributedCount = expected.length - notDistributed.length;
    const presentCount = distributedCount - genuinelyMissing.length;
    const notDistributedNote = notDistributed.length
      ? ` (not in this distribution: ${notDistributed.join(", ")})`
      : "";
    skillsDetail = skillsPassed
      ? `${presentCount}/${distributedCount} present${notDistributedNote}`
      : `${presentCount}/${distributedCount} present — MISSING: ${genuinelyMissing.join(", ")}${notDistributedNote}`;
    if (!skillsPassed) {
      skillsHint =
        `${genuinelyMissing.length} core skill(s) are missing from .claude/skills: ${genuinelyMissing.join(", ")}. ` +
        `rks cannot route work without them. Restore from git: \`git checkout HEAD -- .claude/skills\`. ` +
        `(Do NOT "repair" this with \`routekit project sync\` — a self-targeted sync is what deletes them.)` +
        (notDistributed.length
          ? ` Separately, ${notDistributed.join(", ")} is not part of this distribution and cannot be restored — do not expect the command above to bring it back.`
          : "");
    } else if (notDistributed.length) {
      // Informational only. NO remediation, and deliberately NO `git checkout` instruction: the
      // path was never in this tree's HEAD, so that command silently does nothing and strands the
      // user with a red check they cannot clear. This is the first-run message a public-mirror
      // clone sees, and it must read as "expected", not as "broken".
      skillsHint =
        `${notDistributed.join(", ")} is not part of this distribution and is expected to be absent. ` +
        `Nothing is wrong and there is nothing to restore.`;
    }
  }
  checks.push({
    name: "core_skills",
    passed: skillsPassed,
    detail: skillsDetail,
    hint: skillsHint,
  });

  // github_remote — origin PUSH target real (not placeholder, not push-disabled) AND reachable.
  // Read the PUSH url specifically: a public-mirror clone fetches from a real upstream but has its
  // push url set to the `no_push` sentinel, so the fetch url would falsely read as green. When no
  // explicit push url is configured, `--push` falls back to the fetch url (unchanged behavior).
  let pushUrl = null;
  try {
    const r = spawnSync("git", ["remote", "get-url", "--push", "origin"], { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
    if (r.status === 0 && r.stdout.trim()) pushUrl = r.stdout.trim();
  } catch { /* non-fatal */ }

  let remotePassed = false;
  let remoteHint;
  let remoteDetail = pushUrl;
  if (!pushUrl) {
    remoteHint = "No `origin` remote — add one: `git remote add origin <your repo URL>`";
  } else if (isNoPushRemote(pushUrl)) {
    // Push-disabled public-mirror clone: report as not a valid push target (detail null), not green.
    remoteDetail = null;
    remoteHint = "origin push is disabled on this clone (public mirror) — set your own push remote: `git remote set-url --push origin <your repo URL>`";
  } else if (isPlaceholderRemote(pushUrl)) {
    remoteHint = `origin push url is a placeholder (${pushUrl}) — set a real remote: \`git remote set-url origin <your repo URL>\``;
  } else {
    let reachable = false;
    try {
      const r = spawnSync("git", ["ls-remote", "--exit-code", pushUrl], { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
      reachable = r.status === 0;
    } catch { /* non-fatal */ }
    remotePassed = reachable;
    if (!reachable) remoteHint = `origin push url (${pushUrl}) is not reachable — verify the URL and your access`;
  }
  checks.push({
    name: "github_remote",
    passed: remotePassed,
    detail: remoteDetail,
    hint: remotePassed ? null : remoteHint,
  });

  return checks;
}

/**
 * backlog.feat.preflight-secret-scan-posture: the shell's gitleaks pin. Resolved `__dirname`-relative
 * to the SHELL root (same rule as readDiskRksVersion) and never relative to `projectRoot` — a child
 * project has no pin of its own. Read at CALL TIME (readSecretScanPin), never imported: `scripts/` is
 * outside the mcp-rks npm package, so a module import would break server boot from a published tree.
 */
const SECRET_SCAN_PIN_PATH = path.resolve(__dirname, "../../../../scripts/gitleaks-pin.json");
const SECRET_SCAN_GIT_TIMEOUT_MS = 15_000;
const SECRET_SCAN_VERSION_TIMEOUT_MS = 10_000;
const SECRET_SCAN_REPROVISION_HINT =
  "Re-provision the gate: run `npm install` in the rks shell, or `routekit project upgrade` in a child project.";
/** The by-hand scan, run from the project root (backlog.fix.secret-scan-advice-project-owned-hooks). */
const SECRET_SCAN_BY_HAND_CMD = `sh ${HOOK_REL}`;

/** One line, control characters (C0, DEL, C1) and the Unicode line/paragraph separators removed: a path shown inside a hint. */
function secretScanOneLine(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "");
}

/**
 * Advice when the project owns its git hooks (hooks_path_foreign or foreign_pre_commit). rks did not
 * install or verify its hook there (the project's hooks may or may not call it; rks does not look),
 * `routekit project upgrade` / `npm install` cannot change that (the installer stops at
 * core_hooks_path / foreign_pre_commit and never writes core.hooksPath or a foreign hook), and rks
 * does not look at the project's own hooks or CI. The by-hand command is offered as ready only
 * when both the hook file and a scanner were observed.
 */
function projectOwnedHooksAdvice({ hookReason, hooksPathCfg, foreignPreCommitFile, hookFilePresent, scannerFound }) {
  const why =
    hookReason === "hooks_path_foreign"
      ? `core.hooksPath is set to ${secretScanOneLine(hooksPathCfg)}, so rks did not install or verify its pre-commit hook there`
      : `the git hooks folder already holds the project's own pre-commit file (${secretScanOneLine(foreignPreCommitFile)}), so rks did not install or verify its pre-commit hook there`;
  const what = hookReason === "hooks_path_foreign" ? "core.hooksPath or those hooks" : "that file or the project's hooks";
  const missing = [];
  if (!hookFilePresent) missing.push(`the hook file ${HOOK_REL}`);
  if (!scannerFound) missing.push("a gitleaks scanner");
  // One sentence about upgrade either way: when something a by-hand scan needs is missing, say upgrade
  // can supply it but still will not turn the automatic scan on; otherwise just that it will not turn it on.
  const upgrade = missing.length
    ? `No by-hand scan is ready: ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} missing. ` +
      `\`routekit project upgrade\` (or \`npm install\` in the rks shell) can supply what is missing, but it will not turn the automatic scan on, and rks will not change ${what}.`
    : `\`routekit project upgrade\` and \`npm install\` will not turn the scan on, and rks will not change ${what}.`;
  const byHand = missing.length
    ? ""
    : ` Until then, scan staged changes by hand from the project root: \`${SECRET_SCAN_BY_HAND_CMD}\` (on Windows, run it in Git Bash).`;
  return (
    `rks's gitleaks secret scan is off (${hookReason}): ${why}. ` +
    `rks did not check whether the project's own hooks or CI scan for secrets. ` +
    `${upgrade} Ask the team to add a secret scan to their own hooks or CI.${byHand}`
  );
}

function readSecretScanPin(pinPath) {
  try {
    const v = JSON.parse(fs.readFileSync(pinPath, "utf8"))?.version;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/**
 * Observe — never infer — the gitleaks pre-commit secret-scan posture of one repository.
 *
 * Every posture field comes from an observation on the executed path:
 *  - hookArmed:      one of the two routes installPreCommitShim recognizes is configured AND the hook
 *                    file `.routekit/git-hooks/pre-commit` can run on it:
 *                      - core.hooksPath resolves (shared resolveCoreHooksPath, against projectRoot) to
 *                        `<projectRoot>/.routekit/git-hooks` and the hook file is an executable regular
 *                        file (git skips a hook that is not executable);
 *                      - no core.hooksPath (or one resolving to the default `<git common dir>/hooks`),
 *                        the pre-commit in that hooks folder carries
 *                        PRE_COMMIT_MARKER, and the hook file is a regular file (the shim runs it via
 *                        `exec sh <file>`, so the executable bit is not required).
 *  - hookFilePresent:    `.routekit/git-hooks/pre-commit` exists as a regular file.
 *  - hookFileExecutable: that file is an executable regular file (shared isExecutableFile).
 *  - hookReason:     null when hookArmed; otherwise "hooks_path_foreign" (core.hooksPath points
 *                    elsewhere), "hook_file_missing" (a route is configured but the hook file is absent),
 *                    "hook_file_not_executable" (core.hooksPath route, file present but not executable),
 *                    "foreign_pre_commit" (shim route, and the hooks dir holds a readable pre-commit
 *                    without PRE_COMMIT_MARKER — the project's own hook; the installer's name for it),
 *                    or "not_installed" (neither route configured, the pre-commit entry cannot be read,
 *                    or not a git repository).
 *  - scannerSource:  the hook's own order: <git-common-dir>/rks-tools/gitleaks/<RKS_TOOLS_SCANNER_NAMES>
 *                    ("rks_tools"), then the first executable gitleaks on env.PATH ("path"). The PATH
 *                    lookup uses `env` — by default the MCP SERVER's environment, not the committing
 *                    shell's — so a committing shell with a different PATH may resolve a different
 *                    gitleaks, or none at all.
 *  - scannerVersion: parsed from `<scannerPath> version` (bounded timeout); null when unobservable.
 *  - pinnedVersion:  the shell's scripts/gitleaks-pin.json, read now; null + pin_unreadable on failure.
 *  - overrideSet:    env.RKS_ALLOW_UNSCANNED_COMMIT === "1" in the SERVER environment (the hook's own
 *                    predicate). A value set in a user's shell for one commit is not observable.
 *  - configPresent:  <projectRoot>/.gitleaks.toml exists.
 *
 * git subprocesses go through `spawnImpl` WITHOUT the caller's `env` (git must be found on the
 * server's own PATH; `env` describes the scanner lookup and the override, not the git binary).
 *
 * @param {object} args
 * @param {string} args.projectRoot
 * @param {object} [args.env]         - environment to observe (PATH for the scanner lookup, the override)
 * @param {Function} [args.spawnImpl] - spawnSync-compatible seam
 * @param {string} [args.pinPath]     - pin file; defaults to the shell's scripts/gitleaks-pin.json
 * @param {string} [args.platform]
 * @returns {{ name: "secret_scan", passed: boolean, detail: string, hint: string|null, posture: object }}
 */
export function checkSecretScanPosture({
  projectRoot,
  env = process.env,
  spawnImpl = spawnSync,
  pinPath = SECRET_SCAN_PIN_PATH,
  platform = process.platform,
} = {}) {
  const runGit = (args) => {
    try {
      const r = spawnImpl("git", args, { cwd: projectRoot, encoding: "utf8", timeout: SECRET_SCAN_GIT_TIMEOUT_MS });
      if (!r || r.error || r.status !== 0) return null;
      const out = String(r.stdout ?? "").trim();
      return out || null;
    } catch {
      return null;
    }
  };

  // Observations that need no git.
  const pinnedVersion = readSecretScanPin(pinPath);
  const overrideSet = Boolean(env) && env[OVERRIDE_ENV] === "1";
  let configPresent = false;
  try { configPresent = Boolean(projectRoot) && fs.existsSync(path.join(projectRoot, ".gitleaks.toml")); } catch { /* unobservable */ }

  const commonDirRaw = projectRoot ? runGit(["rev-parse", "--git-common-dir"]) : null;
  const isGitRepo = Boolean(commonDirRaw);

  let hookArmed = false;
  let hookFilePresent = false;
  let hookFileExecutable = false;
  let hookReason = "not_installed";
  let hookRoute = null; // "hooks_path" | "shim" | null
  let scannerSource = null;
  let scannerPath = null;
  let scannerVersion = null;
  let hooksPathCfg = null;
  let foreignPreCommitFile = null;

  if (isGitRepo) {
    const hookFile = path.join(projectRoot, HOOK_REL);
    try { hookFilePresent = fs.statSync(hookFile).isFile(); } catch { /* absent or unobservable */ }
    hookFileExecutable = isExecutableFile(hookFile, platform);

    // Hook arming — the two routes installPreCommitShim recognizes. A foreign core.hooksPath means git
    // never runs the hooks dir, so a shim there arms nothing. Either route also needs the hook file:
    // git runs nothing (core.hooksPath) or the shim's `exec sh` fails (shim route) when it is absent.
    // backlog.fix.secret-scan-project-owned-hooks-report-accuracy: the configured path is resolved by
    // the helper the installer shares, so any spelling of the rks folder is the core.hooksPath route and
    // the repository's default hooks folder falls through to the shim check, as when it is unset.
    hooksPathCfg = runGit(["config", "--get", "core.hooksPath"]);
    const hooksPathClass = resolveCoreHooksPath({ projectRoot, hooksPath: hooksPathCfg, gitCommonDir: commonDirRaw });
    if (hooksPathClass.kind === "foreign") {
      hookReason = "hooks_path_foreign";
    } else if (hooksPathClass.kind === "rks") {
      hookRoute = "hooks_path";
      if (!hookFilePresent) hookReason = "hook_file_missing";
      else if (!hookFileExecutable) hookReason = "hook_file_not_executable";
      else hookReason = null;
    } else {
      let shimArmed = false;
      const hooksDirAbs =
        hooksPathClass.kind === "default"
          ? hooksPathClass.defaultHooksDir
          : (() => {
              const raw = runGit(["rev-parse", "--git-path", "hooks"]);
              return raw ? path.resolve(projectRoot, raw) : null;
            })();
      if (hooksDirAbs) {
        try {
          const shim = path.join(hooksDirAbs, "pre-commit");
          if (fs.existsSync(shim)) {
            // A pre-commit that reads but carries no marker is the project's own hook (the installer's
            // foreign_pre_commit). One that cannot be read (e.g. a directory) stays not_installed.
            if (fs.readFileSync(shim, "utf8").includes(PRE_COMMIT_MARKER)) shimArmed = true;
            else foreignPreCommitFile = shim;
          }
        } catch { /* unobservable → not armed */ }
      }
      if (shimArmed) {
        hookRoute = "shim";
        // The shim runs the hook file via `exec sh`, so presence (not the executable bit) is required.
        hookReason = hookFilePresent ? null : "hook_file_missing";
      } else if (foreignPreCommitFile) {
        hookReason = "foreign_pre_commit";
      }
    }
    hookArmed = hookReason === null;

    // Scanner resolution — the hook's order.
    const binDir = path.join(rksToolsDirFromCommonDir(path.resolve(projectRoot, commonDirRaw)), "gitleaks");
    for (const name of RKS_TOOLS_SCANNER_NAMES) {
      const f = path.join(binDir, name);
      if (isExecutableFile(f, platform)) {
        scannerSource = "rks_tools";
        scannerPath = f;
        break;
      }
    }
    if (!scannerPath) {
      const onPath = findGitleaksOnPath(env, platform);
      if (onPath) {
        scannerSource = "path";
        scannerPath = onPath;
      }
    }

    // Scanner version — observed, never assumed from the pin.
    if (scannerPath) {
      try {
        const r = spawnImpl(scannerPath, ["version"], { encoding: "utf8", timeout: SECRET_SCAN_VERSION_TIMEOUT_MS });
        if (r && !r.error && r.status === 0) {
          const m = String(r.stdout ?? "").match(/\bv?(\d+\.\d+\.\d+)\b/);
          if (m) scannerVersion = m[1];
        }
      } catch { /* unobservable → null */ }
    }
  }

  const armed = hookArmed && scannerSource !== null;

  const warnings = [];
  const hints = [];
  const serverPathNote =
    "The PATH lookup used the MCP server's environment, not the committing shell's: a committing shell " +
    "with a different PATH may resolve a different gitleaks, or none at all.";
  if (scannerSource === "path") {
    warnings.push("unpinned_path_scanner");
    hints.push(`The scanner is an unpinned gitleaks from PATH (${scannerPath}), not the pinned rks-tools copy. ${serverPathNote}`);
  }
  if (scannerPath) {
    if (scannerVersion === null) {
      warnings.push("scanner_version_unreadable");
      hints.push(`Could not read the version of ${scannerPath} (\`version\` failed or printed nothing parseable).`);
    } else if (pinnedVersion !== null && scannerVersion !== pinnedVersion) {
      warnings.push("scanner_version_mismatch");
      hints.push(`Scanner version ${scannerVersion} differs from the pinned ${pinnedVersion}.`);
    }
  }
  if (pinnedVersion === null) {
    warnings.push("pin_unreadable");
    hints.push(`The gitleaks pin (${pinPath}) is missing or unparseable, so the scanner version cannot be compared to it.`);
  }
  if (overrideSet) {
    warnings.push("override_set_in_server_env");
    hints.push(
      `${OVERRIDE_ENV}=1 is set in the MCP server environment: commits made by processes inheriting it skip the secret scan. ` +
        `(A value set in a user's shell for an individual commit is not observable from here.)`,
    );
  }
  if (!configPresent) {
    warnings.push("gitleaks_config_missing");
    hints.push("No .gitleaks.toml in the project root: the hook runs gitleaks with its default ruleset.");
  }

  let detail;
  if (!isGitRepo) {
    detail = "not a git repo";
  } else if (!armed) {
    detail =
      `NOT armed (hook ${hookArmed ? "armed" : `not armed: ${hookReason}`}, ` +
      `scanner ${scannerSource ? `${scannerSource} ${scannerPath}` : "not found in rks-tools or on the MCP server's PATH"})`;
  } else {
    const where = scannerSource === "path" ? `path ${scannerPath}` : "rks_tools";
    detail =
      `armed (${where} ${scannerVersion ?? "version unreadable"}, pin ${pinnedVersion ?? "unreadable"})` +
      (scannerSource === "path" ? " — unpinned" : "");
  }

  if (!armed) {
    const parts = [];
    const projectOwnedHooks = isGitRepo && (hookReason === "hooks_path_foreign" || hookReason === "foreign_pre_commit");
    if (!isGitRepo) {
      parts.push("Not a git repository, so no pre-commit secret scan can run.");
    } else {
      if (hookReason === "hook_file_missing") {
        const effect =
          hookRoute === "shim"
            ? "the managed shim's `exec sh` fails and every commit is refused"
            : "git runs no pre-commit hook and commits are not scanned";
        parts.push(
          `The hook file ${HOOK_REL} is missing (hook_file_missing), so ${effect}. ` +
            `Restore it: \`git checkout -- ${HOOK_REL}\`.`,
        );
      } else if (hookReason === "hook_file_not_executable") {
        parts.push(
          `The hook file ${HOOK_REL} is not executable (hook_file_not_executable), so git skips it and commits are not scanned. ` +
            `Restore the bit: \`chmod +x ${HOOK_REL}\`.`,
        );
      } else if (projectOwnedHooks) {
        parts.push(
          projectOwnedHooksAdvice({
            hookReason,
            hooksPathCfg,
            foreignPreCommitFile,
            hookFilePresent,
            scannerFound: scannerSource !== null,
          }),
        );
      } else if (!hookArmed) {
        parts.push(`The gitleaks pre-commit hook is not armed (${hookReason}), so commits are not scanned.`);
      }
      if (!scannerSource) {
        // The project-owned advice already says the scanner is missing; only the PATH note is added there.
        if (!projectOwnedHooks) parts.push(
          hookArmed
            ? "No gitleaks scanner was found, so the armed hook refuses every commit."
            : "No gitleaks scanner was found.",
        );
        parts.push(serverPathNote);
      }
    }
    // Re-provisioning cannot arm a project that owns its hooks, so that sentence is left out there.
    hints.unshift(projectOwnedHooks ? parts.join(" ") : `${parts.join(" ")} ${SECRET_SCAN_REPROVISION_HINT}`);
  }

  return {
    name: "secret_scan",
    passed: armed,
    detail,
    hint: hints.length ? hints.join(" ") : null,
    posture: {
      armed,
      hookArmed,
      hookFilePresent,
      hookFileExecutable,
      hookReason,
      scannerSource,
      scannerPath,
      scannerVersion,
      pinnedVersion,
      overrideSet,
      configPresent,
      warnings,
    },
  };
}
