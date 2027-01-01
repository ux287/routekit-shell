#!/usr/bin/env node
/**
 * track-write-telemetry.mjs — PostToolUse hook (system tier)
 *
 * Emits telemetry when the Dispatcher makes direct Edit, Write, MultiEdit or NotebookEdit calls.
 * This is the "I wrote a thing" event — creates an audit trail for
 * off-rails operations where agents are bypassed.
 *
 * Writes ONE flat `dispatcher.direct_write` record through the shared appendTelemetry helper
 * (./hook-output.mjs) to .rks/telemetry/events-YYYY-MM-DD.jsonl, the canonical sink read by
 * rks_telemetry_query. The former .routekit/telemetry/guardrails.log write is retired.
 *
 * Matchers: Edit|Write, MultiEdit, NotebookEdit (PostToolUse)
 */
import { shouldStandAside } from "../lib/cursor-import-stand-aside.mjs";
import fs from "fs";
import path from "path";
import { recordWrittenPath } from "../lib/session-state.mjs";
import { appendTelemetry } from "./hook-output.mjs";
// Previews are redacted WHOLE, then cut, so a secret straddling the cut cannot survive as an unrecognised
// fragment. appendTelemetry's whole-record redaction stays as the second layer.
// @see backlog.fix.write-telemetry-preview-redact-before-truncate
import { redactValueSecretsOnly } from "../lib/redact.mjs";

// A preview field is previewed only when it is a string. Any other value previews as "" and the record is
// still written, so a malformed payload can neither drop the audit record nor land an untruncated value.
// @see backlog.fix.write-telemetry-preview-non-string-and-newline-split
const asText = (value) => (typeof value === "string" ? value : "");

// First-line preview, redacted whole then cut. The redactor is line-scoped, so when the first line break
// (LF or CRLF) falls inside a token that only redacts once joined with the next line's leading run, the
// first line's trailing run is masked before the cut. The test is whether the join changes how the first
// line ITSELF redacts: a trailing token the first line already masks redacts the same way joined, so its
// marker is kept. The mask only ever removes characters from today's preview.
function firstLinePreview(text) {
  let line = redactValueSecretsOnly(text).split("\n")[0];
  const nl = text.indexOf("\n");
  if (nl > 0) {
    const head = text.slice(0, nl).replace(/\r$/, "");
    const lead = /^\S*/.exec(text.slice(nl + 1))[0];
    const trail = /\S*$/.exec(head)[0];
    if (lead && trail && !redactValueSecretsOnly(head + lead).startsWith(redactValueSecretsOnly(head))) {
      line = line.replace(/\S*(\r?)$/, "[REDACTED]$1");
    }
  }
  return line.slice(0, 120);
}

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const SCOPE_FILE = path.join(PROJECT_DIR, ".rks", "active-scope.json");
const ACTIVE_PLAN_FILE = path.join(PROJECT_DIR, ".claude", "active-plan.json");

function loadScope() {
  try {
    if (fs.existsSync(SCOPE_FILE)) {
      return JSON.parse(fs.readFileSync(SCOPE_FILE, "utf8"));
    }
  } catch { /* ignore */ }
  return null;
}

function loadActivePlan() {
  try {
    if (fs.existsSync(ACTIVE_PLAN_FILE)) {
      return JSON.parse(fs.readFileSync(ACTIVE_PLAN_FILE, "utf8"));
    }
  } catch { /* ignore */ }
  return null;
}

function findAuthorization(relativePath) {
  const notesDir = path.join(PROJECT_DIR, "notes");
  if (!fs.existsSync(notesDir)) return null;

  try {
    const files = fs.readdirSync(notesDir).filter(f => f.startsWith("backlog.") && f.endsWith(".md") && !f.endsWith(".planner-note.md"));
    const fileName = path.basename(relativePath);

    for (const noteFile of files) {
      const content = fs.readFileSync(path.join(notesDir, noteFile), "utf8");
      if (content.includes(relativePath) || content.includes(fileName)) {
        const statusMatch = content.match(/^status:\s*(.+)$/m);
        const status = statusMatch ? statusMatch[1].trim() : "unknown";
        if (status !== "implemented") {
          return noteFile.replace(/^backlog\./, "").replace(/\.md$/, "");
        }
      }
    }
  } catch { /* ignore */ }
  return null;
}

async function readStdin() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

async function main() {
  const input = JSON.parse(await readStdin());
  if (shouldStandAside({ payload: input })) process.exit(0);
  const { tool_name, tool_input } = input;

  // Track every Claude tool that can write a file (backlog.fix.claude-write-tools-meet-every-write-guard)
  if (!["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool_name)) {
    process.exit(0);
  }

  // The tool's own path field only: notebook_path for NotebookEdit, file_path otherwise, with no path fallback.
  // A call without a non-empty string path records nothing.
  const filePath = tool_name === "NotebookEdit"
    ? tool_input?.notebook_path
    : tool_input?.file_path;
  if (typeof filePath !== "string" || filePath.length === 0) {
    process.exit(0);
  }

  // Session write-ledger: record this path so the read-provenance guardrail lets
  // the session read back a file it just wrote (see the `session_write` branch in
  // read-classification.mjs). Best-effort — recordWrittenPath swallows its own errors.
  recordWrittenPath(filePath);

  // Normalize to relative path
  let relPath = filePath;
  if (filePath.startsWith(PROJECT_DIR)) {
    relPath = filePath.slice(PROJECT_DIR.length).replace(/^\//, "");
  }

  // Gather context from scope file and active plan
  const scope = loadScope();
  const activePlan = loadActivePlan();

  // Build change summary from tool input
  let change = null;
  if (tool_name === "Edit") {
    const oldStr = redactValueSecretsOnly(asText(tool_input?.old_string)).slice(0, 120);
    const newStr = redactValueSecretsOnly(asText(tool_input?.new_string)).slice(0, 120);
    change = { old: oldStr, new: newStr };
    if (tool_input?.replace_all) change.replaceAll = true;
  } else if (tool_name === "Write") {
    const content = asText(tool_input?.content);
    const firstLine = firstLinePreview(content);
    change = { preview: firstLine, length: content.length };
  } else if (tool_name === "MultiEdit") {
    const edits = Array.isArray(tool_input?.edits) ? tool_input.edits : [];
    const first = edits[0] || {};
    change = {
      edits: edits.length,
      old: redactValueSecretsOnly(typeof first.old_string === "string" ? first.old_string : "").slice(0, 120),
      new: redactValueSecretsOnly(typeof first.new_string === "string" ? first.new_string : "").slice(0, 120),
    };
  } else if (tool_name === "NotebookEdit") {
    const source = typeof tool_input?.new_source === "string" ? tool_input.new_source : "";
    change = { preview: firstLinePreview(source), length: source.length };
    if (typeof tool_input?.edit_mode === "string") change.editMode = tool_input.edit_mode;
  }

  // Resolve authority chain: active plan → active scope → backlog search → untracked
  let authority = "untracked";
  let authoritySource = null;
  if (activePlan?.backlog_note) {
    authority = path.basename(activePlan.backlog_note, ".md").replace(/^backlog\./, "");
    authoritySource = "active-plan";
  } else if (scope?.problemId) {
    authority = scope.problemId;
    authoritySource = "active-scope";
  } else {
    const found = findAuthorization(relPath);
    if (found) {
      authority = found;
      authoritySource = "backlog-match";
    }
  }

  // ONE flat object: the shared helper nests it under the envelope's `payload`, so the final
  // record is payload.{tool,file,change,authority,...,problemId} with no payload.payload. The
  // envelope carries the timestamp.
  const event = {
    type: "dispatcher.direct_write",
    tool: tool_name,
    file: relPath,
    change,
    authority,
    authoritySource,
    writeMode: scope?.writeMode || "on-rail",
    activePlan: activePlan?.backlog_note || null,
    sessionId: scope?.sessionId || null,
    problemId: scope?.problemId || null,
  };

  // Single write to the canonical sink
  appendTelemetry(event);

  process.exit(0);
}

main().catch(() => {
  process.exit(0); // On error, exit cleanly — PostToolUse hooks should never block
});
