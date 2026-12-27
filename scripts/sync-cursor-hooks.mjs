#!/usr/bin/env node
/**
 * sync-cursor-hooks.mjs — keeps the rks shell repo's Cursor native hooks in parity with
 * the hooks the shell's own .claude/settings.json runs.
 * backlog.fix.cursor-shell-hooks-parity
 *
 * Usage:
 *   node scripts/sync-cursor-hooks.mjs          # write .cursor/hooks.json
 *   node scripts/sync-cursor-hooks.mjs --check  # exit 1 if missing, stale, or a parity gap exists
 *
 * Shell repo only. Child projects get .cursor/hooks.json from attach/upgrade via
 * buildHookRegistration (packages/cli/src/project/bootstrap.mjs); this script never calls it.
 * The generated .cursor/hooks.json is committed as its own reviewed change: run this script,
 * review the diff, commit. Parity gaps and drift are measured on a temp render before the real
 * file is touched; `wrote` is observed from the file's bytes before and after the write.
 *
 * Only PreToolUse and PostToolUse are read from .claude/settings.json; every other event in its
 * hooks object (SessionStart, Stop and so on) is ignored, and is not reported as a parity gap.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureCursorHooks, CURSOR_HOOKS_REL } from "../packages/cli/src/project/cursor-hooks.mjs";

export const SHELL_SETTINGS_REL = ".claude/settings.json";
const RKS_SERVER = "rks";

export function readShellClaudeHooks(repoRoot) {
  const p = path.join(repoRoot, SHELL_SETTINGS_REL);
  if (!fs.existsSync(p)) return null;
  const settings = JSON.parse(fs.readFileSync(p, "utf8"));
  const hooks = settings && settings.hooks;
  if (!hooks || typeof hooks !== "object") return null;
  return { PreToolUse: hooks.PreToolUse || [], PostToolUse: hooks.PostToolUse || [] };
}

// True only when every alternative begins with another server's literal name (mcp__github__...).
// A pattern in the server position (mcp__.*, mcp__[a-z]+__x) could match an rks tool, so its group
// stays in the parity check.
function onlyOtherMcpServers(matcher) {
  return String(matcher || "")
    .split("|")
    .every((a) => {
      const server = /^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__/.exec(a)?.[1];
      return server !== undefined && server !== RKS_SERVER;
    });
}

export function parityGaps({ claudeHooks, cursorHooks }) {
  const commands = Object.values((cursorHooks && cursorHooks.hooks) || {})
    .flat()
    .map((e) => String((e && e.command) || ""));
  const gaps = [];
  for (const event of ["PreToolUse", "PostToolUse"]) {
    for (const group of claudeHooks[event] || []) {
      if (onlyOtherMcpServers(group.matcher)) continue;
      for (const h of group.hooks || []) {
        if (!commands.some((c) => c.endsWith(`-- ${h.command}`))) {
          gaps.push({ event, matcher: group.matcher, command: h.command });
        }
      }
    }
  }
  return gaps;
}

// Render into a temp root seeded with the current file, so gaps and drift are decided before the
// real file is touched. A throw from ensureCursorHooks (a mixed matcher, after
// backlog.fix.cursor-hooks-mixed-matcher-coverage) propagates from here and nothing is written.
function renderInTemp(current, claudeHooks) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rks-cursor-hooks-"));
  try {
    const file = path.join(tmp, CURSOR_HOOKS_REL);
    if (current !== null) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, current);
    }
    const result = ensureCursorHooks({ projectRoot: tmp, claudeHooks });
    const rendered = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    return { result, rendered };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * backlog.fix.offrail-admits-rendered-cursor-hooks-json: the bytes a write would produce for
 * <repoRoot>/.claude/settings.json, rendered from `seed` (the .cursor/hooks.json bytes to start
 * from, or null for none) instead of the worktree file. Writes nothing under repoRoot.
 * Returns { status: "rendered", bytes: Buffer } or { status: "source_missing" | "invalid" | "parity_gap" }
 * with no bytes. A malformed settings file or a refused matcher throws.
 */
export function renderShellCursorHooks({ repoRoot, seed }) {
  const claudeHooks = readShellClaudeHooks(repoRoot);
  if (!claudeHooks) return { status: "source_missing" };
  const current = seed === null || seed === undefined ? null : Buffer.from(seed);
  const { result, rendered } = renderInTemp(current, claudeHooks);
  if (result.status === "invalid") return { status: "invalid" };
  const gaps = parityGaps({ claudeHooks, cursorHooks: rendered ? JSON.parse(rendered) : null });
  if (gaps.length || rendered === null) return { status: "parity_gap", gaps };
  return { status: "rendered", bytes: Buffer.from(rendered, "utf8") };
}

export function syncShellCursorHooks({ repoRoot, check = false }) {
  const claudeHooks = readShellClaudeHooks(repoRoot);
  if (!claudeHooks) return { status: "source_missing", gaps: [], wrote: false };
  const target = path.join(repoRoot, CURSOR_HOOKS_REL);
  const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
  const { result, rendered } = renderInTemp(current, claudeHooks);
  if (result.status === "invalid") return { status: "invalid", gaps: [], wrote: false };
  // Always measured: a render that produced no file leaves every settings command uncovered.
  const gaps = parityGaps({ claudeHooks, cursorHooks: rendered ? JSON.parse(rendered) : null });
  if (gaps.length) return { status: "parity_gap", gaps, wrote: false };
  if (check) {
    return { status: current !== null && current === rendered ? "unchanged" : "drift", gaps, wrote: false };
  }
  const write = ensureCursorHooks({ projectRoot: repoRoot, claudeHooks });
  if (write.status === "invalid") return { status: "invalid", gaps: [], wrote: false };
  const after = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
  const wrote = after !== current;
  return { status: wrote ? "written" : "unchanged", gaps, wrote };
}

// Compares real paths: through a symlink a plain path comparison is false, and --check would exit 0
// without checking anything.
function isEntryScript() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(self);
  } catch {
    return path.resolve(process.argv[1]) === self;
  }
}

// The file's exact bytes as a string, null when it is missing, or the read error's code.
function observeBytes(file) {
  try {
    return fs.readFileSync(file, "latin1");
  } catch (e) {
    return e.code === "ENOENT" ? null : `unreadable: ${e.code}`;
  }
}

if (isEntryScript()) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--check");
  if (unknown.length) {
    // A misspelled --check must not fall through to write mode.
    console.error(`[sync-cursor-hooks] unknown argument(s): ${unknown.join(" ")}. Usage: node scripts/sync-cursor-hooks.mjs [--check]`);
    process.exit(2);
  }
  const check = args.includes("--check");
  const target = path.join(repoRoot, CURSOR_HOOKS_REL);
  const before = observeBytes(target);
  let outcome;
  try {
    outcome = syncShellCursorHooks({ repoRoot, check });
  } catch (e) {
    // A malformed settings file or a refused matcher throws before the write; a failed write can
    // throw after it. Report what happened to the file, not what was meant to happen.
    const written = observeBytes(target) !== before;
    console.log(`[sync-cursor-hooks] ${CURSOR_HOOKS_REL}: error (file written: ${written ? "yes" : "no"})`);
    console.error(`  ${e?.message || String(e)}`);
    process.exit(1);
  }
  const { status, gaps, wrote } = outcome;
  console.log(`[sync-cursor-hooks] ${CURSOR_HOOKS_REL}: ${status} (file written: ${wrote ? "yes" : "no"})`);
  if (status === "invalid") console.log(`  ${CURSOR_HOOKS_REL} exists but is not a valid hooks file; fix or remove it, then re-run`);
  for (const g of gaps) console.log(`  uncovered ${g.event} '${g.matcher}': ${g.command}`);
  process.exit(status === "written" || status === "unchanged" ? 0 : 1);
}
