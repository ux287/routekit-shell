// Shared protected rks paths. Importers (keep this list current):
//   read/redirect-read-bash-to-agent.mjs  (backlog.fix.child-bash-protected-rks-config-write-routes)
//   system/block-git-during-off-rail.mjs  (backlog.fix.child-bash-protected-rks-config-write-routes)
//   system/protect-system-files.mjs       (backlog.fix.child-config-write-deny-rks-project-json)
// sync-hooks --check skips lib/; byte parity of the three copies is asserted by
// tests/unit/bash-protected-rks-config.test.mjs.
import fs from "fs";
import path from "path";

export const PROTECTED_CONFIG_PATHS = Object.freeze([
  ".rks/project.json",
  ".rks/rag/config.json",
  ".routekit/command-policy.yaml",
  ".rks/protected-files.yml",
]);

export const PROTECTED_STATE_PATHS = Object.freeze([
  ".rks/active-scope.json",
  ".rks/telemetry/research-agent-outage.json",
  ".rks/guardrails-state.json",
  // Directory entry (trailing slash): the directory itself and every path under it.
  ".rks/state/",
  ".mcp.json",
  // backlog.fix.offrail-bash-refuses-env-settings-policy-writes: files whose change re-arms or disarms
  // the rail itself. Never exemptible by any allowedFiles entry. ".env" stands for every .env and
  // .env.<name> file except .env.example (see namesEnvFile).
  ".env",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".rks/review-policy.yaml",
  ".routekit/scope-policy.yaml",
]);

/**
 * Deny-text facts for state entries that rks_guardrails_off / rks_guardrails_on do not write
 * (backlog.fix.protect-rks-state-and-mcp-json-every-posture). The hooks read these so their own
 * sources need no literal for these paths; an entry with no note keeps each hook's existing text.
 */
export const PROTECTED_STATE_NOTES = Object.freeze({
  ".rks/state/": Object.freeze({
    what: "rks runtime state",
    writers: "the rks MCP server and the routekit CLI, each inside its own process",
    route: "The user may edit it directly in their own editor for manual recovery.",
  }),
  ".mcp.json": Object.freeze({
    what: "the MCP server configuration of this project",
    writers: "the routekit CLI (routekit project repin-mcp --id <id>, the repin step of routekit project upgrade and routekit project doctor, and project bootstrap)",
    route: "To change it, the user runs the routekit CLI command that owns the change in their own terminal, or edits the file in their own editor; an agent may propose the exact content for the user to apply.",
  }),
  ".env": Object.freeze({
    what: "a project environment file (.env or .env.<name>, not .env.example), which the rks MCP server loads into its environment",
    writers: "the user in their own editor, and the rks_onboarder tool, which appends only the subscription opt-in line and only after the user agrees",
    route: "To change it, the user edits it in their own editor, or agrees to the rks_onboarder opt-in write; an agent may name the key to change, never its value.",
  }),
  ".claude/settings.json": Object.freeze({
    what: "the Claude Code settings of this project (hooks and permissions)",
    writers: "the user (in their own editor or through Claude Code's own settings and permission prompts) and the routekit CLI (project bootstrap through routekit project attach, routekit project upgrade, and the permission repair of routekit project doctor, which merge the rks hook registration and permissions)",
    route: "To change it, the user runs the routekit CLI command that owns the change in their own terminal, or edits the file in their own editor; an agent may propose the exact change for the user to apply.",
  }),
  ".claude/settings.local.json": Object.freeze({
    what: "the local Claude Code settings of this project (hooks and permissions)",
    writers: "the user, in their own editor or through Claude Code's own permission prompts (the routekit CLI reads it and never writes it)",
    route: "To change it, the user edits it in their own editor or answers a Claude Code permission prompt; an agent may propose the exact change for the user to apply.",
  }),
  ".rks/review-policy.yaml": Object.freeze({
    what: "the review policy that decides how rks reviews a ship, the off-rail ship included",
    writers: "the user, in their own editor",
    route: "To change it, the user edits it in their own editor; an agent may propose the exact change for the user to apply.",
  }),
  ".routekit/scope-policy.yaml": Object.freeze({
    what: "the plan-scope policy the enforce-plan-scope hook reads",
    writers: "the user in their own editor, and the routekit CLI project bootstrap (routekit project attach), which copies the template file only when the project has none",
    route: "To change it, the user edits it in their own editor; an agent may propose the exact change for the user to apply.",
  }),
});

export const PROTECTED_RKS_PATHS = Object.freeze([...PROTECTED_CONFIG_PATHS, ...PROTECTED_STATE_PATHS]);

// Fragment -> protected path. Bare project.json is too common to be a fragment.
const FRAGMENTS = Object.freeze([
  [".rks/project.json", ".rks/project.json"],
  ["rag/config.json", ".rks/rag/config.json"],
  ["command-policy.yaml", ".routekit/command-policy.yaml"],
  ["protected-files.yml", ".rks/protected-files.yml"],
  ["active-scope.json", ".rks/active-scope.json"],
  ["research-agent-outage.json", ".rks/telemetry/research-agent-outage.json"],
  ["guardrails-state.json", ".rks/guardrails-state.json"],
  [".rks/state", ".rks/state/"],
  [".mcp.json", ".mcp.json"],
  ["review-policy.yaml", ".rks/review-policy.yaml"],
  ["scope-policy.yaml", ".routekit/scope-policy.yaml"],
  // The ".claude/settings" prefix also covers settings*.json globs and temp names beside the real file.
  [".claude/settings.local", ".claude/settings.local.json"],
  [".claude/settings", ".claude/settings.json"],
]);

const ANCESTOR_DIRS = Object.freeze(new Set([".", ".rks", ".rks/rag", ".rks/telemetry", ".routekit", ".claude"]));

// .env or .env.<name> at the start of a path component, at any depth. Not process.env, foo.env or .envrc,
// and not .env.example (tracked, holds no secret). Every hit maps to the ".env" entry. A substring row in
// FRAGMENTS would match process.env, so .env has its own matcher.
// @see backlog.fix.offrail-bash-refuses-env-settings-policy-writes
const ENV_FILE_NAME = /(^|[^a-z0-9_])(\.env(?:\.[a-z0-9_.-]+)?)(?![a-z0-9_.-])/g;
const ENV_FILE_ANCHORED = /^\.env(?:\.[a-z0-9_.-]+)?(?![a-z0-9_.-])/;
const ENV_EXEMPT_NAME = ".env.example";

/** True when lowercased, slash-folded text names a protected .env file (see ENV_FILE_NAME). */
export function namesEnvFile(lower) {
  for (const m of String(lower ?? "").matchAll(ENV_FILE_NAME)) if (m[2] !== ENV_EXEMPT_NAME) return true;
  return false;
}

/** Protected paths whose fragment occurs in text (case-insensitive, backslashes folded). */
export function protectedPathsNamedIn(text) {
  const lower = String(text ?? "").toLowerCase().replace(/\\/g, "/");
  const hits = new Set();
  for (const [frag, p] of FRAGMENTS) if (lower.includes(frag)) hits.add(p);
  if (namesEnvFile(lower)) hits.add(".env");
  return [...hits];
}

/**
 * Protected paths whose fragment BEGINS one argument sub-token (case-insensitive, backslashes
 * folded, leading `./` dropped). Anchored, unlike protectedPathsNamedIn: a fragment that occurs only
 * after a leading directory (src/rag/config.json) does not match. The caller splits argument words
 * into sub-tokens first. @see backlog.fix.child-bash-protected-path-precision
 */
export function protectedPathsAnchoredIn(subToken) {
  let s = String(subToken ?? "").toLowerCase().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  const hits = new Set();
  for (const [frag, p] of FRAGMENTS) if (s.startsWith(frag)) hits.add(p);
  const env = ENV_FILE_ANCHORED.exec(s);
  if (env && env[0] !== ENV_EXEMPT_NAME) hits.add(".env");
  return [...hits];
}

/** Protected paths a git checkout/restore pathspec word may touch. Fail-closed. */
export function pathspecProtectedPaths(word, projectDir, baseDir = projectDir) {
  const w = String(word ?? "");
  if (!w) return [];
  if (w.startsWith(":") || /[*?[]/.test(w)) return [...PROTECTED_RKS_PATHS];
  const named = protectedPathsNamedIn(w);
  if (named.length) return named;
  const root = path.resolve(projectDir);
  const rel = path.relative(root, path.resolve(root, baseDir, w)).split(path.sep).join("/").toLowerCase() || ".";
  if (rel.split("/").every((s) => s === "..")) return [...PROTECTED_RKS_PATHS];
  // A directory entry (trailing slash) names the directory itself and every path under it.
  const under = PROTECTED_RKS_PATHS.filter((p) => p.endsWith("/") && (rel === p.slice(0, -1) || rel.startsWith(p)));
  if (under.length) return under;
  if (ANCESTOR_DIRS.has(rel)) return PROTECTED_RKS_PATHS.filter((p) => rel === "." || p.startsWith(rel + "/"));
  return PROTECTED_RKS_PATHS.includes(rel) ? [rel] : [];
}

/**
 * Config paths exempted by an EXACT allowedFiles entry of a scoped off-rail session.
 * Any read/parse problem yields an empty set (deny). State paths are never returned.
 */
export function exemptConfigPaths(projectDir) {
  try {
    const root = path.resolve(projectDir);
    const scope = JSON.parse(fs.readFileSync(path.join(root, ".rks", "active-scope.json"), "utf8"));
    if (!scope || scope.writeMode !== "scoped" || !Array.isArray(scope.allowedFiles)) return new Set();
    const out = new Set();
    for (const entry of scope.allowedFiles) {
      if (typeof entry !== "string" || /[*?[]/.test(entry)) continue;
      const rel = path.relative(root, path.resolve(root, entry)).split(path.sep).join("/");
      if (PROTECTED_CONFIG_PATHS.includes(rel)) out.add(rel);
    }
    return out;
  } catch {
    return new Set();
  }
}
