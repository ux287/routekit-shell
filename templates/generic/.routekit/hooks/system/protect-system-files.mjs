#!/usr/bin/env node
/**
 * protect-system-files.mjs — PreToolUse hook (system tier)
 *
 * Hard block on Edit / Write / MultiEdit / NotebookEdit to files that the
 * Dispatcher or Governors must not modify directly. Three classes:
 *
 *   1. User-only system files (no exemption, ever):
 *        CLAUDE.md (Dispatcher instructions), .claude/settings.json and
 *        .claude/settings.local.json (hooks + permissions), and every .env or
 *        .env.<name> file at any depth except .env.example (environment the rks
 *        MCP server loads), matched case-insensitively
 *        (backlog.fix.offrail-bash-refuses-env-settings-policy-writes).
 *
 *   2. rks project config — the PROTECTED_CONFIG_PATHS list of the shared lib
 *      hooks/lib/protected-rks-paths.mjs. Denied unless the off-rail scope file
 *      (.rks/active-scope.json under CLAUDE_PROJECT_DIR) parses, has
 *      writeMode "scoped", and its allowedFiles holds an entry that, once
 *      normalized, EQUALS the target path. Glob entries never exempt. Any
 *      problem reading the scope file denies (fail-closed).
 *
 *   3. rks state — the lib's PROTECTED_STATE_PATHS list. Written by rks itself
 *      (the rks MCP server, or the processes the lib's PROTECTED_STATE_NOTES
 *      names for an entry), never by an agent tool call; never exemptible. An
 *      entry ending in "/" is a directory entry: it covers the directory itself
 *      and every path under it.
 *
 * Classes 2 and 3 match case-insensitively on every platform. Targets are
 * classified in a lexical form (path.resolve against CLAUDE_PROJECT_DIR) and a
 * canonical form (realpath of the deepest existing ancestor, relative to the
 * realpath of CLAUDE_PROJECT_DIR); a hit in either form counts, and the state
 * class wins. A target outside the project root is classified by suffix
 * ("/" + entry, or for a directory entry also by a "/" + entry segment) and is
 * never exempt.
 *
 * The lists are loaded by a guarded dynamic import of the shared lib. If the lib
 * cannot be loaded (or lacks either list), every write whose path has a segment
 * equal to .rks or .routekit, or to the top-level state file that branch names,
 * is denied (case-insensitive).
 *
 * Exit codes:
 *   0 = allow
 *   2 = block
 */
import fs from "node:fs";
import path from "node:path";

const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

const PROTECTED_PATTERNS = [
  /\/CLAUDE\.md$/,
  /^CLAUDE\.md$/,
  /\/\.claude\/settings.*\.json$/,
  /^\.claude\/settings.*\.json$/,
  // .env and .env.<name>, any depth, never .env.example. Case-insensitive.
  // backlog.fix.offrail-bash-refuses-env-settings-policy-writes
  /(^|\/)\.env(\.(?!example$)[^/]*)?$/i,
];

async function readStdin() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

const LIB_NAME = "protected-rks-paths.mjs";

function deny(message) {
  process.stderr.write(message);
  process.exit(2);
}

function isStringList(v) {
  return Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s.length > 0);
}

/** Load the shared lists; null on any failure. */
async function loadLib() {
  try {
    const mod = await import(new URL(`../lib/${LIB_NAME}`, import.meta.url));
    if (!isStringList(mod.PROTECTED_CONFIG_PATHS) || !isStringList(mod.PROTECTED_STATE_PATHS)) return null;
    return mod;
  } catch {
    return null;
  }
}

const toSlash = (p) => p.split(path.sep).join("/").replace(/\\/g, "/");

/**
 * The shared user-only system file lib; null on any failure, and null unless it exports both
 * predicates as functions. backlog.feat.system-file-signed-apply-rail
 */
async function loadUserOnlyLib() {
  try {
    const mod = await import(new URL("../lib/user-only-system-files.mjs", import.meta.url));
    if (typeof mod.isUserOnlySystemFile !== "function" || typeof mod.railNamedFor !== "function") return null;
    return mod;
  } catch {
    return null;
  }
}

/** "routekit" when the project holds packages/mcp-rks/package.json; "child" otherwise or on any error. */
function hookProjectKind(projectDir) {
  try {
    return fs.existsSync(path.join(projectDir, "packages", "mcp-rks", "package.json")) ? "routekit" : "child";
  } catch {
    return "child";
  }
}

/**
 * Canonical absolute form: realpath of the deepest existing ancestor with the
 * remaining segments re-appended. Dangling symlinks are followed via readlink.
 * Errors other than ENOENT propagate (the caller denies).
 */
function canonicalize(abs, depth = 0) {
  if (depth > 40) {
    const err = new Error(`too many symbolic links resolving ${abs}`);
    err.code = "ELOOP";
    throw err;
  }
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  let st = null;
  try {
    st = fs.lstatSync(abs);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (st && st.isSymbolicLink()) {
    return canonicalize(path.resolve(path.dirname(abs), fs.readlinkSync(abs)), depth + 1);
  }
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  return path.join(canonicalize(parent, depth + 1), path.basename(abs));
}

/**
 * Classify one absolute path against one root.
 * Returns { cls: "state"|"config"|null, entry, inside, rel }.
 */
function classify(abs, root, lists) {
  const relRaw = path.relative(root, abs);
  const rel = toSlash(relRaw);
  const inside = !path.isAbsolute(relRaw) && rel !== ".." && !rel.startsWith("../");
  // An entry ending in "/" is a directory entry: it matches the directory itself and every path
  // under it. Other entries match exactly. backlog.fix.protect-rks-state-and-mcp-json-every-posture
  const find = (list) => {
    if (inside) {
      const lower = rel.toLowerCase();
      return list.find((e) => {
        const el = e.toLowerCase();
        if (!el.endsWith("/")) return el === lower;
        return lower === el.slice(0, -1) || lower.startsWith(el);
      });
    }
    const absLower = toSlash(abs).toLowerCase();
    return list.find((e) => {
      const el = e.toLowerCase();
      if (!el.endsWith("/")) return absLower.endsWith("/" + el);
      return absLower.endsWith("/" + el.slice(0, -1)) || absLower.includes("/" + el);
    });
  };
  const stateEntry = find(lists.state);
  if (stateEntry) return { cls: "state", entry: stateEntry, inside, rel };
  const configEntry = find(lists.config);
  if (configEntry) return { cls: "config", entry: configEntry, inside, rel };
  return { cls: null, entry: null, inside, rel };
}

/** Config entries exempted by an EXACT allowedFiles entry of a scoped off-rail session. */
function exemptConfigEntries(projectDir, lib) {
  if (typeof lib.exemptConfigPaths === "function") {
    try {
      const out = lib.exemptConfigPaths(projectDir);
      return out instanceof Set ? out : new Set();
    } catch {
      return new Set();
    }
  }
  try {
    const root = path.resolve(projectDir);
    const scope = JSON.parse(fs.readFileSync(path.join(root, ".rks", "active-scope.json"), "utf8"));
    if (!scope || scope.writeMode !== "scoped" || !Array.isArray(scope.allowedFiles)) return new Set();
    const out = new Set();
    for (const entry of scope.allowedFiles) {
      if (typeof entry !== "string" || /[*?[]/.test(entry)) continue;
      const rel = toSlash(path.relative(root, path.resolve(root, entry)));
      if (lib.PROTECTED_CONFIG_PATHS.includes(rel)) out.add(rel);
    }
    return out;
  } catch {
    return new Set();
  }
}

function configMessage(display, entry) {
  return (
    `\n⛔ Write blocked: ${display} is rks project config (${entry})\n` +
    `   Agents may not write rks project config directly. Governed routes:\n` +
    `   - Onboarding / initialization: the rks MCP tools rks_init, rks_rag_init or rks_onboarder,\n` +
    `     or the \`routekit project\` CLI, write this file server-side.\n` +
    `   - Any other change: file a story (/po or /pipeline) whose targetFiles lists the exact path\n` +
    `     ${entry}, take it to arch-approved, and build it guardrails-off; during that off-rail\n` +
    `     session this hook allows exactly that path.\n` +
    `   - The user may edit the file directly in their own editor.\n\n`
  );
}

function stateMessage(display, entry, lib) {
  const notes = lib && lib.PROTECTED_STATE_NOTES && typeof lib.PROTECTED_STATE_NOTES === "object" ? lib.PROTECTED_STATE_NOTES : null;
  const note = notes && Object.prototype.hasOwnProperty.call(notes, entry) ? notes[entry] : null;
  if (note) {
    return (
      `\n⛔ Write blocked: ${display} is ${note.what} (${entry})\n` +
      `   It is written only by ${note.writers}.\n` +
      `   No story or off-rail scope can exempt it.\n` +
      `   ${note.route}\n\n`
    );
  }
  const writer = entry.toLowerCase().includes("telemetry/")
    ? "the Research Agent run"
    : "rks_guardrails_off / rks_guardrails_on";
  return (
    `\n⛔ Write blocked: ${display} is rks server-written state (${entry})\n` +
    `   This file is written only by the rks MCP server (${writer}).\n` +
    `   No story or off-rail scope can exempt it.\n` +
    `   The user may still edit it directly in their own editor for manual recovery.\n\n`
  );
}

async function main() {
  const input = JSON.parse(await readStdin());
  // Guarded dynamic import: this hook keeps only node: builtin static imports so a lone copy
  // with no lib/ still loads. If the predicate cannot load, the hook enforces as before.
  try {
    const { shouldStandAside } = await import("../lib/cursor-import-stand-aside.mjs");
    if (shouldStandAside({ payload: input })) process.exit(0);
  } catch {
    // predicate unavailable: do not stand aside
  }
  const { tool_name } = input;
  const tool_input = input.tool_input || {};

  if (!WRITE_TOOLS.includes(tool_name)) {
    process.exit(0);
  }

  // Every path field present is judged; any one refused refuses the call
  // (backlog.fix.claude-write-tools-meet-every-write-guard).
  const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  for (const filePath of writePathsOrDeny(tool_name, tool_input)) {
    await checkWritePath(filePath, PROJECT_DIR);
  }
  process.exit(0);
}

const WRITE_PATH_FIELDS = ["file_path", "notebook_path", "path"];

/**
 * Every path field present in a write-tool payload, own field first. The own field is notebook_path for
 * NotebookEdit and file_path otherwise, with no tool_input.path fallback (the own-field rule of enforce-plan-scope and
 * redirect-edit-to-governor). A missing own field, or any present path field that is not a non-empty string,
 * is refused with a message naming the tool and the field.
 */
function writePathsOrDeny(toolName, toolInput) {
  const isPath = (v) => typeof v === "string" && v.length > 0;
  const has = (field) => Object.prototype.hasOwnProperty.call(toolInput, field);
  const own = toolName === "NotebookEdit" ? "notebook_path" : "file_path";
  // No tool_input.path fallback: a call without its own field is refused. @see backlog.fix.write-guards-own-path-field-parity
  const refuse = (field) => deny(
    `\n⛔ ${toolName} blocked: its ${field} is missing, empty or not a string\n` +
    `   A write-tool call must name the file it writes, and every path field it carries\n` +
    `   (file_path, notebook_path, path) must be a non-empty string.\n\n`
  );
  if (!isPath(toolInput[own])) refuse(own);
  const paths = [toolInput[own]];
  for (const field of WRITE_PATH_FIELDS) {
    if (field === own || !has(field)) continue;
    if (!isPath(toolInput[field])) refuse(field);
    paths.push(toolInput[field]);
  }
  return paths;
}

/** Judge one written path. Returns when the path is allowed; exits 2 when it is refused. */
async function checkWritePath(filePath, PROJECT_DIR) {

  // Class 1 — user-only system files (string-slice matching, unchanged).
  let relPath = filePath;
  if (filePath.startsWith(PROJECT_DIR)) {
    relPath = filePath.slice(PROJECT_DIR.length).replace(/^\//, "");
  }
  // backlog.feat.system-file-signed-apply-rail: the inline PROTECTED_PATTERNS stay the floor. The shared
  // lib is loaded by a guarded dynamic import and only ever ADDS refusals (a union); when it is absent or
  // malformed the inline list still refuses every Class 1 path. The lib also chooses the refusal text.
  const userOnly = await loadUserOnlyLib();
  const libRefuses = userOnly !== null && (userOnly.isUserOnlySystemFile(filePath) || userOnly.isUserOnlySystemFile(relPath));
  const inlineRefuses = PROTECTED_PATTERNS.some((pattern) => pattern.test(filePath) || pattern.test(relPath));
  if (inlineRefuses || libRefuses) {
    let railText = "";
    try {
      if (userOnly !== null && userOnly.railNamedFor(relPath, hookProjectKind(PROJECT_DIR))) {
        railText =
          `   To change it through rks, a Governor records the exact content with rks_system_file_propose and\n` +
          `   the user runs \`routekit system-file apply <storyId>\`, which verifies the user's signature first.\n`;
      }
    } catch {
      railText = "";
    }
    deny(
      `\n⛔ Write blocked: ${relPath} is a protected system file\n` +
      `   This file is managed by the user only. Governors and Dispatchers must not modify it.\n` +
      railText +
      `   The user may edit the file directly in their own editor.\n\n`
    );
  }

  const root = path.resolve(PROJECT_DIR);
  const abs = path.resolve(root, filePath);

  // Classes 2 and 3 — protected rks paths, loaded fail-closed.
  const lib = await loadLib();
  if (!lib) {
    const segs = [...filePath.split(/[\\/]+/), ...abs.split(/[\\/]+/)].map((s) => s.toLowerCase());
    // .mcp.json is named here only because the list that holds it could not be loaded.
    if (segs.includes(".rks") || segs.includes(".routekit") || segs.includes(".mcp.json")) {
      deny(
        `\n⛔ Write blocked: ${filePath}\n` +
        `   The rks protected-path list (hooks/lib/${LIB_NAME}) could not be loaded.\n` +
        `   Writes under .rks/ and .routekit/ and to .mcp.json are denied until the hook library is restored.\n\n`
      );
    }
    return;
  }

  const lists = { config: lib.PROTECTED_CONFIG_PATHS, state: lib.PROTECTED_STATE_PATHS };
  let lexical;
  let canonical;
  try {
    lexical = classify(abs, root, lists);
    let realRoot = root;
    try {
      realRoot = fs.realpathSync(root);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    canonical = classify(canonicalize(abs), realRoot, lists);
  } catch (err) {
    deny(
      `\n⛔ Write blocked: ${filePath}\n` +
      `   The target path could not be resolved (${err.code || err.message}); protected rks paths are checked fail-closed.\n\n`
    );
  }

  const stateHit = [lexical, canonical].find((c) => c.cls === "state");
  if (stateHit) deny(stateMessage(filePath, stateHit.entry, lib));

  const configHit = [lexical, canonical].find((c) => c.cls === "config");
  if (configHit) {
    const entry = configHit.entry;
    const exactInside =
      lexical.inside && canonical.inside &&
      lexical.cls === "config" && canonical.cls === "config" &&
      lexical.rel === entry && canonical.rel === entry;
    if (exactInside && exemptConfigEntries(root, lib).has(entry)) return;
    deny(configMessage(filePath, entry));
  }
}

main().catch((err) => {
  // Fail closed: this hook protects CLAUDE.md, .claude/settings*.json and the protected rks paths
  // in every posture, so an error denies whether or not an off-rail session is active.
  process.stderr.write(`\nprotect-system-files: write denied fail-closed because the hook threw: ${err?.message ?? err}\n\n`);
  process.exit(2);
});
