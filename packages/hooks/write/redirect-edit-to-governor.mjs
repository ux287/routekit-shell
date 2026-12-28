#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect Edit/Write/MultiEdit/NotebookEdit → Governor
 *
 * The Dispatcher does not edit files directly. All code changes
 * go through Governor → Playbook → Delivery Agent.
 */
import fs from "fs";
import path from "path";
import os from "os";

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-edit-to-governor: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let readHookInput, getProjectId, appendTelemetry,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
  isKeyless, isKeylessNotesTarget;
try {
  ({
    readHookInput, getProjectId, appendTelemetry,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
    isKeyless, isKeylessNotesTarget,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, buildRedirectOutput, denyWithRedirect, isGuardrailsOff,
    isKeyless, isKeylessNotesTarget].some((f) => typeof f !== "function")
  || typeof PROJECT_DIR !== "string"
) denyOnModuleLoadFailure("system/hook-output.mjs");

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

// True only when filePath resolves inside a harness agent-memory directory
// (<homedir>/.claude/projects/<slug>/memory/). Directory-anchored — never a
// substring match — and fail-closed: any error or non-string input returns false.
function isMemoryDirPath(filePath) {
  try {
    if (!filePath || typeof filePath !== "string") return false;
    // Expand a leading ~ to the home directory, then resolve to a normalized
    // absolute path so tilde / absolute / PROJECT_DIR-relative forms all match.
    let p = filePath;
    if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(PROJECT_DIR, p);
    // Require the ordered segments .claude → projects → <slug> → memory, with the
    // target file strictly inside that memory directory.
    const segs = abs.split(path.sep);
    for (let i = 0; i + 4 < segs.length; i++) {
      if (segs[i] === ".claude" && segs[i + 1] === "projects" && segs[i + 2] && segs[i + 3] === "memory") {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// Every Claude tool that can write a file, and every path field such a call can carry.
// @see backlog.fix.claude-write-tools-meet-every-write-guard
const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const WRITE_PATH_FIELDS = ["file_path", "notebook_path", "path"];

/**
 * Every path field present in a write-tool payload, own field first (notebook_path for NotebookEdit,
 * file_path otherwise). A missing own field, or any present path field that is not a non-empty string,
 * is denied here, in this hook's deny form, with a reason naming the tool and the field.
 */
function writePathsOrDeny(toolName, toolInput) {
  const own = toolName === "NotebookEdit" ? "notebook_path" : "file_path";
  const isPath = (v) => typeof v === "string" && v.length > 0;
  const deny = (field) => denyWithRedirect({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `${toolName} denied: its ${field} is missing, empty or not a string. A write-tool call must name the file ` +
        `it writes in ${own}, and every path field it carries (file_path, notebook_path, path) must be a non-empty string.`,
    },
  });
  if (!isPath(toolInput[own])) deny(own);
  const paths = [toolInput[own]];
  for (const field of WRITE_PATH_FIELDS) {
    if (field === own || !Object.prototype.hasOwnProperty.call(toolInput, field)) continue;
    if (!isPath(toolInput[field])) deny(field);
    paths.push(toolInput[field]);
  }
  return paths;
}

async function main() {
  const hookData = await readHookInput();
  const toolName = hookData.tool_name;

  if (!WRITE_TOOLS.includes(toolName)) process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const toolInput = hookData.tool_input || {};
  const writePaths = writePathsOrDeny(toolName, toolInput);
  // Decide on the first path field that is not allowed on its own (outside the active scope, and not a
  // keyless-notes target in keyless mode); when every field is allowed, on the tool's own field.
  const isAllowedAlone = (p) => isFileInActiveScope(p) || (isKeyless() && isKeylessNotesTarget(p));
  // Evaluate once. A call is allowed only when this one evaluation finds every present path field allowed on
  // its own; the allow exits below are bound to it and never re-decide. @see backlog.fix.redirect-edit-mixed-field-keyless-coverage
  const notAllowed = writePaths.filter((p) => !isAllowedAlone(p));
  const filePath = notAllowed.length > 0 ? notAllowed[0] : writePaths[0];

  if (notAllowed.length === 0 && filePath && isFileInActiveScope(filePath)) process.exit(0);

  // Keyless mode (INV-4 bounded write): the ONE keyless write target is the keyless-notes.*
  // namespace. Gated by the SHARED realpath-anchored isKeylessNotesTarget — nothing else opens.
  // Inserted AFTER the active-scope early-exit and BEFORE the memory/catch-all redirect so the
  // ordering (active-scope < keyless-notes < memory < governor) pinned by memory-write-redirect
  // is preserved, and key-present behavior is byte-identical (isKeyless() short-circuits false).
  if (notAllowed.length === 0 && filePath && isKeyless() && isKeylessNotesTarget(filePath)) process.exit(0);

  // Agent-memory writes: redirect to the /memory skill, which owns an atomic
  // write → commit → embed (commit strictly before embed). Deny output is built
  // inline — no Governor route — so buildRedirectOutput is not used here.
  if (filePath && isMemoryDirPath(filePath)) {
    const memProjectId = getProjectId();
    const slug = path.basename(filePath, path.extname(filePath));
    appendTelemetry({
      ts: new Date().toISOString(),
      hook: "redirect-edit-to-governor",
      blocked: true,
      reason: `Agent memory write redirected to /memory skill (slug: ${slug}).`,
      file: filePath.slice(0, 200),
      projectId: memProjectId,
    });
    denyWithRedirect({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Agent memory must be saved via the /memory skill (atomic write → commit → embed). Do not write directly to ~/.claude/.",
        additionalContext: [
          "REDIRECT ORDER — agent memory is project-local in this repository.",
          "",
          `Do NOT write to ${filePath.slice(0, 200)} — that path is outside the repo:`,
          "not committed, not shared with teammates, not RAG-indexed.",
          "",
          "Invoke the /memory skill to save this memory:",
          `  slug: ${slug}`,
          "  content: <the memory content from the Write payload>",
          "",
          "The /memory skill performs an atomic write → commit → embed and saves",
          "the memory as a project-local Dendron note that is committed with the",
          "repo and RAG-indexed.",
          "",
          "This is a hard redirect — do not retry the ~/.claude/ path, and do not",
          "attempt a bare Write to the project notes directory.",
        ].join("\n"),
      },
    });
    return;
  }

  const projectId = getProjectId();

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-edit-to-governor",
    blocked: true,
    reason: `File changes must go through a Governor. See CLAUDE.md for the Build pattern (max_turns: 80).`,
    file: filePath.slice(0, 200),
    projectId,
  });

  denyWithRedirect(buildRedirectOutput({
    reason: toolName + " must go through the Governor. Do not modify files directly.",
    agent: "governor",
    agentParams: { projectId, query: toolName + " " + filePath.slice(0, 150) },
    instructions: [
      "Launch a Governor with the Build pattern from CLAUDE.md.",
      "Be specific about what to create or modify and the expected outcome.",
    ],
    project: projectId,
  }));
}

main().catch((err) => {
  process.stderr.write("Hook error: " + err.message + "\n");
  process.exit(0);
});
