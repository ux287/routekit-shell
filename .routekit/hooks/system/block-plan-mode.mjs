#!/usr/bin/env node
/**
 * block-plan-mode.mjs — PreToolUse hook (system tier)
 *
 * Blocks EnterPlanMode in rks projects. Plan mode is never appropriate here:
 * the rks workflow (PO → QA → ARCH → build) replaces everything plan mode
 * provides, and all write hooks prevent direct implementation anyway.
 *
 * Redirects to /research (investigation) or /pipeline (implementation).
 *
 * Exit codes:
 *   0 = pass-through for a payload naming any tool other than EnterPlanMode
 *   2 = block EnterPlanMode with redirect message, or refuse fail-closed when
 *       the payload cannot be read as an object naming a tool (fixed stderr text:
 *       no thrown text and no stdin content)
 */

const HOOK = "block-plan-mode";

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

  let data;
  try {
    data = JSON.parse(input);
  } catch {
    refuse("it could not parse its input as JSON");
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    refuse("its input is not a JSON object");
  }

  // Positive non-applicability first: a payload naming another tool passes through.
  if (typeof data.tool_name === "string" && data.tool_name !== "EnterPlanMode") {
    process.exit(0);
  }
  if (data.tool_name !== "EnterPlanMode") refuse("its input names no tool");

  process.stderr.write(
    "Plan mode is not used in rks projects.\n" +
    "Use one of the following instead:\n" +
    "  /research — to investigate a question or design a solution\n" +
    "  /pipeline — to build new functionality end-to-end\n"
  );
  process.exit(2);
}

main().catch(() => refuse("it hit an unexpected error"));
