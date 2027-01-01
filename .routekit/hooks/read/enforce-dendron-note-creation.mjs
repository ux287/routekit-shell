#!/usr/bin/env node
/**
 * Template: Enforce Dendron MCP for note creation
 * PreToolUse hook: block Write to notes/*.md except allowed exceptions
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (with message to stderr)
 */
import fs from "node:fs";
import path from "node:path";

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nenforce-dendron-note-creation: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let shouldStandAside;
try {
  ({ shouldStandAside } = await import("../lib/cursor-import-stand-aside.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/cursor-import-stand-aside.mjs");
}
if (typeof shouldStandAside !== "function") denyOnModuleLoadFailure("lib/cursor-import-stand-aside.mjs");
let isKeyless, isKeylessNotesTarget;
try {
  ({ isKeyless, isKeylessNotesTarget } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if ([isKeyless, isKeylessNotesTarget].some((f) => typeof f !== "function")) denyOnModuleLoadFailure("system/hook-output.mjs");

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();

const isNotesMd = (relativePath) => /^notes\/.*\.md$/.test(relativePath);
const isDraftNamespace = (relativePath) => /^notes\/drafts\./.test(relativePath) || /^notes\/scratch\./.test(relativePath);

const hasRagFalseFrontmatter = (absolutePath) => {
  try {
    if (!fs.existsSync(absolutePath)) return false;
    const contents = fs.readFileSync(absolutePath, "utf8");
    return /(^|\n)\s*rag\s*:\s*false(\s|\n)/m.test(contents);
  } catch {
    return false;
  }
};

async function main() {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let hookData;
  try {
    hookData = JSON.parse(input);
    if (shouldStandAside({ payload: hookData })) process.exit(0);
  } catch {
    denyOnRuntimeError();
  }
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();

  const toolName = hookData.tool_name;

  if (toolName === "Edit") process.exit(0);
  if (toolName !== "Write") process.exit(0);

  const toolInput = hookData.tool_input || {};

  const filePath = toolInput.file_path;
  if (!filePath) process.exit(0);

  let relativePath = filePath;
  if (filePath.startsWith(PROJECT_DIR)) {
    relativePath = filePath.slice(PROJECT_DIR.length).replace(/^\//, "");
  }

  if (!isNotesMd(relativePath)) process.exit(0);
  if (isDraftNamespace(relativePath)) process.exit(0);

  // Keyless mode (INV-4): permit a raw Write to the keyless-notes.* namespace — the ONE keyless
  // write target. Gated by the SHARED realpath-anchored isKeylessNotesTarget from hook-output.mjs
  // (NOT this hook's lexical `relativePath`, which has no ../ handling) so there is exactly one
  // keyless-notes path decision across all write hooks (no drift). Fail-closed on the predicate.
  if (isKeyless() && isKeylessNotesTarget(filePath)) process.exit(0);

  const absolutePath = path.isAbsolute(filePath) ? filePath : path.join(PROJECT_DIR, filePath);
  if (hasRagFalseFrontmatter(absolutePath)) process.exit(0);

  const msg = [
    "",
    "⛔ Direct note creation blocked by enforce-dendron-note-creation hook.",
    "   Use Dendron MCP tooling to create notes so frontmatter, IDs, and schemas are correct:",
    "     - dendron_create_note",
    "     - Edit (for existing notes)",
    "",
    "   Exceptions: notes/drafts.* or notes/scratch.* and notes with `rag: false` in frontmatter.",
    ""
  ].join("\n");
  process.stderr.write(msg);
  process.exit(2);
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nenforce-dendron-note-creation: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
