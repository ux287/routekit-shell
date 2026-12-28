#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Enforce git workflow policies
 *
 * Blocks dangerous git operations and requires tests before commit.
 * Suggests proper workflow (PRs, GitHub MCP) when blocking.
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (with message to stderr)
 */
import fs from "fs";
import path from "path";
import { execSync } from "child_process";

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nenforce-git-workflow: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let normalizeToolName;
try {
  ({ normalizeToolName } = await import("../lib/cursor-tool-name.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/cursor-tool-name.mjs");
}
if (typeof normalizeToolName !== "function") denyOnModuleLoadFailure("lib/cursor-tool-name.mjs");
let yaml;
try {
  ({ default: yaml } = await import("../lib/js-yaml.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/js-yaml.mjs");
}
if (!yaml || typeof yaml.load !== "function") denyOnModuleLoadFailure("lib/js-yaml.mjs");
let resolveGateCommand, runGateCommand, renderCommand, commitIsGateExempt;
try {
  ({ resolveGateCommand, runGateCommand, renderCommand, commitIsGateExempt } = await import("../lib/project-test-command.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/project-test-command.mjs");
}
if ([resolveGateCommand, runGateCommand, renderCommand, commitIsGateExempt].some((f) => typeof f !== "function")) {
  denyOnModuleLoadFailure("lib/project-test-command.mjs");
}
let shouldStandAside;
try {
  ({ shouldStandAside } = await import("../lib/cursor-import-stand-aside.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/cursor-import-stand-aside.mjs");
}
if (typeof shouldStandAside !== "function") denyOnModuleLoadFailure("lib/cursor-import-stand-aside.mjs");

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const CONFIG_PATH = path.join(PROJECT_DIR, ".routekit", "git-policy.yaml");

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    // Default policy if no config
    return {
      protected_branches: ["main", "dev"],
      blocked_operations: [],
      // No test_command literal: the command resolves from .rks/project.json, then a policy
      // string, then npm test only when package.json declares scripts.test (D2, A1).
      require_tests: { before_commit: true }
    };
  }
  const content = fs.readFileSync(CONFIG_PATH, "utf8");
  return yaml.load(content) || {};
}

function getCurrentBranch() {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: PROJECT_DIR,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    }).trim();
  } catch {
    return null;
  }
}

function isGitCommand(command) {
  return /^\s*git\s+/.test(command) || /&&\s*git\s+/.test(command) || /;\s*git\s+/.test(command);
}

function extractGitCommands(command) {
  // Extract all git commands from a potentially chained command
  const gitCmdRegex = /git\s+[^;&|]+/g;
  return command.match(gitCmdRegex) || [];
}

async function main() {
  // Read hook input from stdin
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let hookData;
  try {
    hookData = JSON.parse(input);
    if (shouldStandAside({ payload: hookData })) process.exit(0);
  } catch {
    process.exit(0);
  }

  const toolName = normalizeToolName(hookData.tool_name);
  const toolInput = hookData.tool_input || {};

  // Only enforce on Bash tool
  if (toolName !== "Bash") {
    process.exit(0);
  }

  const command = toolInput.command || "";

  // Only check git commands
  if (!isGitCommand(command)) {
    process.exit(0);
  }

  const config = loadConfig();
  const currentBranch = getCurrentBranch();
  const gitCommands = extractGitCommands(command);

  // Check each git command against blocked operations
  for (const gitCmd of gitCommands) {
    // Check blocked operations
    for (const blocked of config.blocked_operations || []) {
      const pattern = new RegExp(blocked.pattern, "i");
      const branches = blocked.branches || config.protected_branches || [];

      if (pattern.test(gitCmd)) {
        // Check if current branch is in the blocked branches list
        if (branches.length === 0 || branches.includes(currentBranch)) {
          process.stderr.write(
            `\n⛔ ${blocked.message || "Operation blocked by git policy"}\n` +
            `   Command: ${gitCmd}\n` +
            `   Branch: ${currentBranch}\n` +
            `\n   💡 Consider using a Pull Request workflow instead.\n\n`
          );
          process.exit(2);
        }
      }
    }

    // Check for force push to protected branches
    if (/push.*--force|push.*-f\b/.test(gitCmd)) {
      const protectedBranches = config.protected_branches || ["main", "dev"];
      for (const branch of protectedBranches) {
        if (gitCmd.includes(branch) || currentBranch === branch) {
          process.stderr.write(
            `\n⛔ Force push to protected branch blocked\n` +
            `   Command: ${gitCmd}\n` +
            `   Branch: ${branch}\n` +
            `\n   💡 Use a Pull Request to merge changes to ${branch}.\n\n`
          );
          process.exit(2);
        }
      }
    }

    // Check for direct push to protected branches (optional, can be configured)
    if (/^git\s+push\s+/.test(gitCmd) && !gitCmd.includes("--force") && !gitCmd.includes("-f")) {
      const protectedBranches = config.protected_branches || ["main", "dev"];
      for (const branch of protectedBranches) {
        // Check if pushing to a protected branch
        if (gitCmd.includes(`origin ${branch}`) || gitCmd.includes(`origin/${branch}`)) {
          if (config.require_pr_for_protected !== false) {
            process.stderr.write(
              `\n⛔ Direct push to protected branch blocked\n` +
              `   Command: ${gitCmd}\n` +
              `   Branch: ${branch}\n` +
              `\n   💡 Create a Pull Request to merge changes to ${branch}.\n\n`
            );
            process.exit(2);
          }
        }
      }
    }

    // Check for commits - require tests first
    if (/^git\s+commit\b/.test(gitCmd)) {
      const requireTests = config.require_tests || {};
      if (requireTests.before_commit) {
        // backlog.fix.git-workflow-hook-ignores-project-test-command
        // D4: a commit whose paths are provably all notes/ or non-prompt .rks/ skips the gate.
        // Evaluated BEFORE resolution, so a broken .rks/project.json can still be repaired.
        if (commitIsGateExempt(gitCmd, PROJECT_DIR)) {
          process.stderr.write(`\n🧪 Test gate skipped: every path in this commit is under notes/ or .rks/ (excluding .rks/prompts/).\n\n`);
          continue;
        }
        const resolved = resolveGateCommand(PROJECT_DIR, requireTests.test_command, "commit");
        if (resolved.action === "skip") {
          process.stderr.write(`\n🧪 Test gate skipped: ${resolved.reason}.\n\n`);
          continue;
        }
        if (resolved.action === "block") {
          process.stderr.write(
            `\n⛔ Tests must pass before committing\n` +
            `   Error: ${resolved.reason}\n` +
            `\n   💡 Fix the declared test command and try again.\n\n`
          );
          process.exit(2);
        }
        const rendered = renderCommand(resolved.cmd, resolved.args);
        process.stderr.write(`\n🧪 Running tests before commit...\n`);

        const result = runGateCommand(PROJECT_DIR, resolved.cmd, resolved.args);
        if (!result.success) {
          process.stderr.write(
            `\n⛔ Tests must pass before committing\n` +
            `   Command: ${rendered}\n` +
            `   Source: ${resolved.source}\n` +
            `   Error: ${result.message}\n` +
            `\n   💡 Fix the failing tests and try again.\n\n`
          );
          process.exit(2);
        }
        process.stderr.write(`✅ Tests passed\n\n`);
      }
    }
  }

  // All checks passed
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`Hook error: ${err.message}\n`);
  process.exit(0); // On error, allow to avoid blocking work
});
