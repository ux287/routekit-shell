// The one definition of the user-only system files that protect-system-files.mjs refuses to every agent
// write tool (its Class 1). Imported by the hook, rks_exec's pre-flight, rks_plan_ready, guard-surface.mjs,
// rks_system_file_propose and `routekit system-file apply`, so all of them refuse and admit the same set.
// Changing this list is a guard change. Pure: no import, no read, no environment.
// backlog.feat.system-file-signed-apply-rail

// Class 1 exactly as protect-system-files.mjs PROTECTED_PATTERNS holds it.
export const USER_ONLY_SYSTEM_FILE_PATTERNS = Object.freeze([
  /\/CLAUDE\.md$/,
  /^CLAUDE\.md$/,
  /\/\.claude\/settings.*\.json$/,
  /^\.claude\/settings.*\.json$/,
  // .env and .env.<name>, any depth, never .env.example. Case-insensitive.
  /(^|\/)\.env(\.(?!example$)[^/]*)?$/i,
]);

// The environment files among them. The signed rail never serves these: a proposal would copy their
// content into .rks/state/, so the only route for an environment file stays the user's own editor.
const ENVIRONMENT_FILE = /(^|\/)\.env(\.(?!example$)[^/]*)?$/i;

const toSlash = (p) => p.replace(/\\/g, "/");

/** True when a repo-relative or absolute path names a user-only system file. */
export function isUserOnlySystemFile(p) {
  if (typeof p !== "string" || !p) return false;
  const s = toSlash(p);
  return USER_ONLY_SYSTEM_FILE_PATTERNS.some((re) => re.test(s));
}

/** True for a user-only system file the signed rail may serve at all: every one except environment files. */
export function isRailServedSystemFile(p) {
  return isUserOnlySystemFile(p) && !ENVIRONMENT_FILE.test(toSlash(p));
}

/**
 * Whether a refusal names the signed rail for this repo-relative path. Text only: the write is refused
 * either way. In a routekit copy the rail serves every user-only file except environment files. In a
 * child it serves only root CLAUDE.md (outside the rks-managed block); .claude/settings*.json is
 * rks-owned there. Any other projectKind names no rail.
 */
export function railNamedFor(relPath, projectKind) {
  if (!isRailServedSystemFile(relPath)) return false;
  if (projectKind === "routekit") return true;
  if (projectKind === "child") return toSlash(relPath) === "CLAUDE.md";
  return false;
}
