#!/usr/bin/env node
/**
 * block-concurrent-vitest.mjs — PreToolUse hook (system tier)
 *
 * Blocks a second `vitest run` Bash command when one is already running.
 * Uses RKS_MOCK_VITEST_RUNNING env var for test mocking.
 *
 * Exit 0 + JSON stdout (deny) = vitest already running, block the command
 * Exit 0 (no output)          = allow
 * Exit 2 + stderr             = refused fail-closed: the hook could not decide
 *
 * A call outside this guard's protection (a command without `vitest run`) is settled with
 * builtin code before any fallible step, so a broken lib or a missing pgrep cannot block it.
 * Every other error path refuses with fixed stderr text: no thrown text and no stdin content.
 */
import { spawnSync } from "node:child_process";

const HOOK = "block-concurrent-vitest";

function refuse(what) {
  try {
    process.stderr.write(`\n${HOOK}: tool call refused fail-closed because ${what}.\n\n`);
  } finally {
    process.exit(2);
  }
}

/** "running", "idle", or "undecided" when pgrep could not run or failed. */
function vitestProbe() {
  if (process.env.RKS_MOCK_VITEST_RUNNING === "1") return "running";
  if (process.env.RKS_MOCK_VITEST_RUNNING === "0") return "idle";
  const result = spawnSync("pgrep", ["-f", "vitest run"], { encoding: "utf8" });
  if (result.error || (result.status !== 0 && result.status !== 1)) return "undecided";
  return result.status === 0 && typeof result.stdout === "string" && result.stdout.trim().length > 0 ? "running" : "idle";
}

async function main() {
  let input = "";
  try {
    for await (const chunk of process.stdin) input += chunk;
  } catch {
    refuse("it could not read its input");
  }

  let hookData;
  try {
    hookData = JSON.parse(input);
  } catch {
    refuse("it could not parse its input as JSON");
  }
  if (hookData === null || typeof hookData !== "object" || Array.isArray(hookData)) {
    refuse("its input is not a JSON object");
  }

  // Positive non-applicability first, with builtin code alone.
  const command = typeof hookData.tool_input?.command === "string" ? hookData.tool_input.command : "";
  if (!command.includes("vitest run")) process.exit(0);

  let normalizeToolName;
  try {
    ({ normalizeToolName } = await import("../lib/cursor-tool-name.mjs"));
  } catch {
    refuse("it could not load the cursor-tool-name module");
  }
  if (typeof normalizeToolName !== "function") refuse("it could not load the cursor-tool-name module");

  if (normalizeToolName(hookData.tool_name) !== "Bash") process.exit(0);

  const state = vitestProbe();
  if (state === "undecided") refuse("pgrep could not tell whether a vitest run is in progress");
  if (state !== "running") process.exit(0);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "BLOCKED: vitest process is already running. Wait for the current run to complete before launching another.",
      additionalContext:
        "Only one vitest run may execute at a time. See CLAUDE.md ## Test Execution.",
    },
  }));
  process.exit(0);
}

main().catch(() => refuse("it hit an unexpected error"));
