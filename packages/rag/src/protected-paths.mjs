/**
 * The protected-path rule (backlog.fix.rag-embed-refuses-secret-bearing-paths).
 *
 * One source for "is this path secret-bearing?". The server-side content egress policy
 * (packages/mcp-rks/src/shared/content-egress-policy.mjs) imports it, and so does the RAG embedder,
 * which may not import the mcp-rks package. The rules mirror the Read deny rules in
 * .claude/settings.json and are stricter where they differ: every rule matches case-insensitively,
 * and every basename starting with ".env" is protected.
 *
 * Name equivalence: a "\\" (a filename character on POSIX) or a control character refuses the path
 * outright, and so does any segment holding "~<digit>" (an NTFS 8.3 alias). Each rule is matched
 * against the lower-cased name and against an NFKD fold, each with and without every segment cut at
 * its first ":" and stripped of trailing dots and spaces. Names only: no file system access.
 *
 * Leaf module: no imports, so any package can import it without a cycle.
 */

const PROTECTED_BASENAMES = Object.freeze([".mcp.json", ".npmrc", ".pypirc"]);
const PROTECTED_BASENAME_PREFIXES = Object.freeze([".env", ".dev.vars", "credentials"]);
const PROTECTED_EXTENSIONS = Object.freeze([".pem", ".key"]);
const PROTECTED_DIRECTORIES = Object.freeze(["secrets", "credentials", ".aws", ".ssh"]);
const PROTECTED_PATH_SUFFIXES = Object.freeze(["config/database.yml", "config/credentials.json"]);
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const SHORT_NAME_ALIAS = /~\d/;
const MARK_OR_IGNORABLE = /[\p{M}\p{Default_Ignorable_Code_Point}]/gu;

export const PROTECTED_PATH_RULES = Object.freeze({
  basenames: PROTECTED_BASENAMES,
  basenamePrefixes: PROTECTED_BASENAME_PREFIXES,
  extensions: PROTECTED_EXTENSIONS,
  directories: PROTECTED_DIRECTORIES,
  pathSuffixes: PROTECTED_PATH_SUFFIXES,
});

const lowerName = (segment) => segment.toLowerCase();
const foldedName = (segment) => segment.normalize("NFKD").replace(MARK_OR_IGNORABLE, "").toUpperCase().toLowerCase();
// Win32 resolves "k.pem." and "k.pem " to k.pem, and "k.pem::$DATA" to its data stream.
const strippedName = (segment) => segment.split(":")[0].replace(/[. ]+$/, "");

function ruleForSegments(segments) {
  const base = segments[segments.length - 1] || "";
  if (segments.some((segment) => SHORT_NAME_ALIAS.test(segment))) return "short_name_alias";
  if (PROTECTED_BASENAMES.includes(base)) return "protected_basename";
  if (PROTECTED_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix))) return "protected_basename";
  // endsWith, not path.extname: extname(".pem") is "" (a leading-dot name has no extension).
  if (PROTECTED_EXTENSIONS.some((ext) => base.endsWith(ext))) return "protected_extension";
  if (segments.some((segment) => PROTECTED_DIRECTORIES.includes(segment))) return "protected_directory";
  const joined = segments.join("/");
  if (PROTECTED_PATH_SUFFIXES.some((suffix) => joined === suffix || joined.endsWith(`/${suffix}`))) return "protected_path";
  return null;
}

/** The rule a repo-relative "/"-separated path matches, or null. Names only; no filesystem access. */
export function protectedPathRule(relPosix) {
  const raw = String(relPosix);
  if (CONTROL_CHARACTER.test(raw)) return "control_character";
  // On POSIX "\\" is part of a filename. Splitting on it would turn ".env\\x" into basename "x" and
  // pass it; refusing it cannot be bypassed. On win32 path.relative never returns one after toPosix.
  if (raw.includes("\\")) return "backslash_in_path";
  const segments = raw.split("/").filter(Boolean);
  for (const fold of [lowerName, foldedName]) {
    const folded = segments.map(fold).join("/").split("/").filter(Boolean);
    for (const candidate of [folded, folded.map(strippedName).filter(Boolean)]) {
      const rule = ruleForSegments(candidate);
      if (rule) return rule;
    }
  }
  return null;
}

/**
 * true when a "/"-separated path must never be indexed or returned: protectedPathRule matches it,
 * or it cannot be judged (empty or non-string input, or a throw). Fail closed.
 */
export function isProtectedIndexPath(relPosix) {
  try {
    if (typeof relPosix !== "string" || relPosix === "") return true;
    return protectedPathRule(relPosix) !== null;
  } catch {
    return true;
  }
}
