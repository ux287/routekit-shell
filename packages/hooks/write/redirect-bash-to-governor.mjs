#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect Bash → Governor
 *
 * Intercepts ALL Bash tool calls and redirects through the Governor.
 * Bash commands must be orchestrated — the Governor picks the right
 * agent (git, run, etc.) based on the command.
 *
 * Output mechanism:
 *   Exit 0 + no output = allow (guardrails off only)
 *   Exit 0 + JSON hookSpecificOutput = deny with redirect via additionalContext
 *
 * @see backlog.governor.hook-routing
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-bash-to-governor: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let scanShellWords;
try {
  ({ scanShellWords } = await import("../lib/shell-words.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/shell-words.mjs");
}
if (typeof scanShellWords !== "function") denyOnModuleLoadFailure("lib/shell-words.mjs");
let readHookInput, getProjectId, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff, maskSecretWords;
try {
  ({
    readHookInput, getProjectId, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff, maskSecretWords,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
    maskSecretWords].some((f) => typeof f !== "function")
) denyOnModuleLoadFailure("system/hook-output.mjs");

/*
 * Program-running git routes (backlog.fix.shell-bash-git-read-verb-external-program-exec).
 * A git command admitted below must never run an external program. Three layers, each
 * fail-closed, apply to every git command:
 *  - option layer: a word (quotes stripped) starting with one of these prefixes, or holding
 *    a %G signature placeholder. --no-ext-diff / --no-textconv start with --no- and do not match.
 *  - environment layer: any of these variables present in the hook environment.
 *  - config layer: a program-running key in the effective git config read for the payload cwd
 *    and/or CLAUDE_PROJECT_DIR (both when they differ), with a bounded timeout. No directory
 *    to read, or any failed, non-zero or timed-out read, redirects.
 */
const GIT_PROGRAM_OPTION_PREFIXES = ["--ext", "--textc", "--show-sig", "--submodule"];
const GIT_PROGRAM_ENV_VARS = [
  "GIT_EXTERNAL_DIFF", "GIT_PAGER", "PAGER",
  "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
];
const GIT_CONFIG_READ_TIMEOUT_MS = 5_000;
const GIT_PROGRAM_CONFIG_KEYS = [
  /^diff\.external$/,
  /^diff\..+\.command$/,
  /^diff\..+\.textconv$/,
  /^filter\..+\.(clean|process|smudge)$/,
  /^core\.pager$/,
  /^pager\./,
  /^log\.showsignature$/,
  /^gpg\.program$/,
  /^gpg\..+\.program$/,
  /^submodule\./,
];

function gitProgramOptionPresent(cmd) {
  return cmd.replace(/['"]/g, "").split(/\s+/).some(
    (w) => w.includes("%G") || GIT_PROGRAM_OPTION_PREFIXES.some((p) => w.startsWith(p)),
  );
}

function gitProgramEnvPresent(env) {
  return GIT_PROGRAM_ENV_VARS.some((k) => env[k] !== undefined);
}

/** True when the config entry (lowercased key, raw value) can make git run a program. */
function isProgramConfigEntry(key, value) {
  if (key === "core.fsmonitor") return String(value).trim().toLowerCase() !== "false";
  return GIT_PROGRAM_CONFIG_KEYS.some((re) => re.test(key));
}

/** True only when the effective config for dir was read and holds no program-running key. */
function gitConfigClean(dir) {
  let r;
  try {
    r = spawnSync("git", ["config", "--list", "--includes", "-z"], {
      cwd: dir,
      env: process.env,
      encoding: "utf8",
      timeout: GIT_CONFIG_READ_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return false;
  }
  if (r.error || r.status !== 0 || r.signal || typeof r.stdout !== "string") return false;
  for (const entry of r.stdout.split("\0")) {
    if (!entry) continue;
    const nl = entry.indexOf("\n");
    const key = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    const value = nl === -1 ? "" : entry.slice(nl + 1);
    if (isProgramConfigEntry(key, value)) return false;
  }
  return true;
}

/** Directories whose git config governs a command: payload cwd, else CLAUDE_PROJECT_DIR; both when they differ. */
function gitConfigDirs(hookCwd) {
  const dirs = [];
  if (typeof hookCwd === "string" && hookCwd) dirs.push(path.resolve(hookCwd));
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (typeof projectDir === "string" && projectDir) {
    const p = path.resolve(projectDir);
    if (!dirs.includes(p)) dirs.push(p);
  }
  return dirs;
}

/** True when nothing in the options, environment or effective config can make this git command run a program. */
function gitCommandRunsNoProgram(cmd, hookCwd) {
  if (gitProgramOptionPresent(cmd)) return false;
  if (gitProgramEnvPresent(process.env)) return false;
  const dirs = gitConfigDirs(hookCwd);
  if (!dirs.length) return false;
  return dirs.every(gitConfigClean);
}

/**
 * Read-only CI observability allowlist.
 *
 * CI inspection is observability, not a governed mutation — the same class as
 * the read-only research/telemetry agents that already run under guardrails-on.
 * These commands (used by the /ci skill) are therefore permitted to run Bash
 * directly while guardrails are on. MUTATING gh (run rerun/cancel/delete, workflow
 * run/dispatch, pr comment/edit/close/merge) is deliberately NOT listed and
 * continues to redirect to the Governor.
 *
 * Matching is ANCHORED on the leading command tokens after trim (never a
 * substring), and any UNQUOTED shell control/redirection/chaining metacharacter,
 * or ambiguous quoting, rejects the command outright — so an allowlisted prefix
 * cannot smuggle a second command (e.g. "gh run list && gh pr merge",
 * "gh run list; rm -rf"). Metacharacters inside balanced quotes are literal text
 * (scanShellWords); the anchored regexes still run on the raw string, so a quoted
 * verb (git "log") does not match. @see backlog.fix.bash-metachar-check-quote-aware
 */
function isReadOnlyCiCommand(command, hookCwd) {
  const cmd = String(command || "").trim();
  if (!cmd) return false;
  // Reject unquoted shell control / redirection / chaining and ambiguous quoting so nothing can ride along.
  if (!scanShellWords(cmd).ok) return false;
  // git log, show and diff take --output=<file>, which writes a file instead of stdout. They are
  // not admitted (backlog.fix.shell-bash-drop-git-content-read-verbs), and the git forms that are
  // (git rev-parse, git branch) are terminal-anchored to fixed flag sets. This refusal is
  // defence-in-depth for every git command (backlog.fix.shell-bash-git-read-verb-output-file-write),
  // so widening an anchored alternative later cannot admit --output. Fail closed: strip every quote
  // character, split on whitespace, and refuse any git command carrying a word that starts
  // with --out (--output, --output=<f>, --out=<f>, "--output=x", --o''utput=x). This is
  // stricter than the scanner's dequoted words: a --out inside a quoted argument is refused too.
  if (/^git(\s|$)/.test(cmd) && cmd.replace(/['"]/g, "").split(/\s+/).some((w) => w.startsWith("--out"))) return false;
  const isGit = /^git(\s|$)/.test(cmd);
  // Option and environment layers first (no spawn); the config read runs only for a git command
  // the anchored regexes below would admit.
  if (isGit && (gitProgramOptionPresent(cmd) || gitProgramEnvPresent(process.env))) return false;
  const admitted = (
    /^gh\s+run\s+(list|view|download)(\s|$)/.test(cmd) ||
    // `gh run watch` polls one run until it completes (read-only). A numeric run id is
    // REQUIRED immediately after the verb: a bare `gh run watch` opens an interactive picker.
    /^gh\s+run\s+watch\s+\d+(\s|$)/.test(cmd) ||
    /^node\s+scripts\/analyze-vitest-report\.mjs(\s|$)/.test(cmd) ||
    // git rev-parse is admitted ONLY in its no-history forms, mirroring Solution 2a of
    // backlog.fix.read-provenance-git-content-exemption: exactly `--abbrev-ref HEAD`, or
    // one or more repository/path flags and nothing else (terminal-anchored). Any other
    // form (`git rev-parse HEAD`, `--short HEAD`, `--verify <ref>`) prints commit hashes
    // and redirects. git status, log, show and diff are NOT admitted: they print file
    // contents and history, which route through the Research Governor (Read Boundary Rule).
    // --output in any form is refused above for every git command, rev-parse included.
    // So are program-running options, environment and config (gitCommandRunsNoProgram).
    /^git\s+rev-parse\s+--abbrev-ref\s+HEAD\s*$/.test(cmd) ||
    /^git\s+rev-parse(\s+(--show-toplevel|--git-dir|--absolute-git-dir|--git-common-dir|--show-prefix|--show-cdup|--is-inside-work-tree|--is-inside-git-dir|--is-bare-repository|--is-shallow-repository))+\s*$/.test(cmd) ||
    // `git branch` is a mode-multiplexer, so this is TERMINAL-anchored: the whole command
    // must be `git branch` + only name-listing flags + end-of-string. A trailing mutating flag
    // (`git branch -v -d foo`) breaks the group and does NOT match → redirect. Bare
    // `git branch` (lists) matches; `git branch <name>` (create) does not. `-v` is NOT
    // admitted: it prints each branch head's commit hash and subject line (history), which
    // routes through the Research Governor like git log.
    /^git\s+branch(\s+(--list|--show-current|-a|-r|-l))*\s*$/.test(cmd)
  );
  if (!admitted) return false;
  return isGit ? gitCommandRunsNoProgram(cmd, hookCwd) : true;
}

async function main() {
  const hookData = await readHookInput();
  const toolName = hookData.tool_name;

  if (toolName !== "Bash") process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  const command = toolInput.command || "";

  // Read-only CI observability commands run directly under guardrails-on.
  if (isReadOnlyCiCommand(command, hookData.cwd)) process.exit(0);

  const projectId = getProjectId();

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-bash-to-governor",
    blocked: true,
    reason: "Bash commands must go through the Governor. See CLAUDE.md.",
    // backlog.fix.hook-secret-redaction-at-source: redact the FULL command first, then truncate.
    command: maskSecretWords(command).slice(0, 200),
    projectId,
  });

  // Preserve guardrail-bump attribution WITHOUT re-emitting the raw command.
  //
  // emitGuardrailBump derives the blocked-tool name as
  //   blockedTool || agentParams.tool || <first token of agentParams.command>
  // (hook-output.mjs). Passing `tool` explicitly resolves to the SAME value the
  // command-derivation produced, so dashboards aggregating on it are unchanged —
  // while `command` no longer has to appear in agentParams at all.
  const commandTool = command.trim().split(/\s+/)[0] || "Bash";

  denyWithRedirect(buildRedirectOutput({
    reason: "Bash commands must go through the Governor, not run directly.",
    // NOT an MCP tool name. This previously said "mcp__rks__rks_agent_run", which
    // cannot service a shell command: its schema is { agent, input } and it dispatches
    // LLM agents from a registry, none of whose input schemas accepts a command string.
    // There is NO ad-hoc command-execution tool available to a Governor, so naming one
    // sent every Bash redirect to a dead end. Two Governors followed it and stalled;
    // a human ran the commands manually. Describe what IS possible instead.
    agent: "governor",
    agentParams: { projectId, tool: commandTool },
    instructions: [
      "There is NO ad-hoc command-execution tool. Do NOT call mcp__rks__rks_agent_run —",
      "it dispatches LLM agents, not shell commands, and will not run this.",
      "",
      "What IS available, in order of preference:",
      "1. Read-only inspection runs directly, no redirect: gh run list|view|download,",
      "   gh run watch <numeric-run-id>, node scripts/analyze-vitest-report.mjs,",
      "   git rev-parse --abbrev-ref HEAD, git rev-parse with only repository/path flags",
      "   (--show-toplevel, --git-dir, --is-inside-work-tree and the like), and",
      "   name-listing forms of git branch (git branch --show-current for the current",
      "   branch; not -v). Re-check your command against that list.",
      "   git status, log, show and diff, git rev-parse HEAD and git branch -v are NOT",
      "   direct: file contents, history and commit hashes go through the Research",
      "   Governor; clean-tree state comes from rks_git_state called by a Governor.",
      "   A git command carrying --output in any form (--output=<file>, quoted, or",
      "   abbreviated to --out) is redirected, because --output writes a file.",
      "   A git command is also redirected when it could run an external program:",
      "   an option such as --ext-diff, --textconv, --show-signature, --submodule or a",
      "   %G format; a program-running git config key (diff.external, diff.<x>.textconv,",
      "   core.pager, pager.<cmd> and the like) or an unreadable config; or GIT_PAGER,",
      "   PAGER, GIT_EXTERNAL_DIFF, GIT_CONFIG or a GIT_CONFIG_* variable in the environment.",
      "   Config keys reached through include.path or includeIf count as effective config.",
      "2. If the command is part of implementing a story, it belongs in a plan as a",
      "   run_command step, executed via rks_exec — that is the only sanctioned path",
      "   to a shell in this repo.",
      "3. Test runs are driven by a story's testFiles frontmatter, not invoked ad hoc.",
      "4. Otherwise, ask the user to run it in their terminal and paste the output.",
    ],
    project: projectId,
  }));
}

main().catch((err) => {
  process.stderr.write(`Hook error: ${err.message}\n`);
  process.exit(0); // On error, allow to avoid blocking work
});
