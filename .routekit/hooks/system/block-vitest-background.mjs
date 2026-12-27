#!/usr/bin/env node
/**
 * block-vitest-background.mjs — PreToolUse hook (system tier)
 *
 * Blocks any Bash call that runs `vitest run` with run_in_background: true.
 * Background vitest launches produce empty output files while running, causing
 * polling loops, cascading rg/node processes, and CPU thrash.
 *
 * Exit 0 + JSON stdout (deny) = blocked
 * Exit 0 (no output)          = allow
 * Exit 2 + stderr             = refused fail-closed: the hook could not decide
 *
 * A call outside this guard's protection (a command without `vitest run`) is settled with
 * builtin code before any fallible step, so a broken lib cannot block it. Every other error
 * path refuses with fixed stderr text: no thrown text and no stdin content.
 */

const HOOK = "block-vitest-background";

function refuse(what) {
  try {
    process.stderr.write(`\n${HOOK}: tool call refused fail-closed because ${what}.\n\n`);
  } finally {
    process.exit(2);
  }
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

  const isBackground = hookData.tool_input?.run_in_background === true;
  if (!isBackground) process.exit(0);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "BLOCKED: vitest run must be called synchronously. Use a single foreground call with a timeout. See CLAUDE.md § Test Execution.",
      additionalContext:
        "Run vitest synchronously, read the output once when it exits. No background. No monitor. No retry loop.",
    },
  }));
  process.exit(0);
}

main().catch(() => refuse("it hit an unexpected error"));
