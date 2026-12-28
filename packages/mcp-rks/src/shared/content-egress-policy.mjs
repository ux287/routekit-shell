/**
 * Content egress policy (backlog.fix.gate-excerpts-withhold-protected-paths).
 *
 * The one server-side answer to "may a tool response, or a note the server writes, carry lines of
 * this file?". A gate, plan or refine tool asks it before returning or persisting any excerpt of a
 * target file. It mirrors the Read deny rules in .claude/settings.json permissions.deny (the read
 * policy the caller already lives under) and is stricter where they differ: every rule matches
 * case-insensitively, and every basename starting with ".env" is protected, a superset of
 * isDotenvSecretPath in @routekit/rag.
 *
 * Name equivalence: a name the file system or the platform resolves to a protected file is refused
 * too. On POSIX a "\\" is a filename character, not a separator, so any path holding one is refused
 * outright; so is any control character, and any segment holding "~<digit>" (an NTFS 8.3 alias).
 * Each rule is matched against the lower-cased name and against an NFKD fold (marks and
 * default-ignorable code points removed, then upper- and lower-cased, for case-insensitive APFS),
 * each with and without every segment cut at its first ":" (NTFS streams) and stripped of trailing
 * dots and spaces (Win32 drops them). Each of these only adds refusals.
 *
 * Fail closed: an empty or non-string path or root, an absolute path, a path that resolves outside
 * the project root (lexically or through a symlink), a file system error other than ENOENT while
 * resolving, a symlink loop, and any thrown error all answer { allowed: false }. Nothing here reads
 * file content.
 *
 * Existence-independent: symlinks are resolved by resolveUnprotected, which matches every name, and
 * every symlink's link text, against the protected rules BEFORE touching it. No protected path is ever
 * stat'ed, resolved or opened, so the answer never reveals whether a protected file exists.
 */
import fs from "node:fs";
import path from "node:path";

const PROTECTED_BASENAMES = Object.freeze([".mcp.json", ".npmrc", ".pypirc"]);
const PROTECTED_BASENAME_PREFIXES = Object.freeze([".env", ".dev.vars", "credentials"]);
const PROTECTED_EXTENSIONS = Object.freeze([".pem", ".key"]);
const PROTECTED_DIRECTORIES = Object.freeze(["secrets", "credentials", ".aws", ".ssh"]);
const PROTECTED_PATH_SUFFIXES = Object.freeze(["config/database.yml", "config/credentials.json"]);
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const SHORT_NAME_ALIAS = /~\d/;
const MARK_OR_IGNORABLE = /[\p{M}\p{Default_Ignorable_Code_Point}]/gu;

export const CONTENT_EGRESS_RULES = Object.freeze({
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

const isOutside = (rel) => rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
const toPosix = (rel) => rel.split(path.sep).join("/");
const MAX_SYMLINK_HOPS = 40;

/**
 * Resolve a root-relative "/"-separated path to its real root-relative form without touching a
 * protected name. Each component is matched against protectedPathRule BEFORE it is lstat'ed, and a
 * symlink's target is matched from its link text BEFORE it is followed, so no protected path is ever
 * passed to a file system call and the answer depends only on names (the path's own and the link texts
 * met on the way), never on whether a protected file exists. An absent component (ENOENT) ends the
 * walk: the rest of the path is joined lexically and matched by name. An absolute link text is followed
 * only when it starts with the project root, as given or as its real path; any other is outside.
 *
 * Returns { rel, isDirectory } for a path it allows, or { refused } with a protectedPathRule reason,
 * "outside_project_root", "realpath_failed" (a file system error other than ENOENT, or a project root
 * that cannot be resolved) or "symlink_loop". Reads no file content. Exported for the off-rail
 * write-scope check (backlog.fix.offrail-scope-never-probes-protected-entries).
 */
export function resolveUnprotected(projectRoot, relPosix) {
  const lexicalRoot = path.resolve(projectRoot);
  let realRoot;
  try {
    realRoot = fs.realpathSync(lexicalRoot);
  } catch {
    return { refused: "realpath_failed" };
  }
  const splitLink = (text) => text.split(path.sep === "\\" ? /[\\/]/ : "/").filter(Boolean);
  const pending = String(relPosix).split("/").filter(Boolean);
  const done = [];
  let isDirectory = true;
  let hops = 0;
  while (pending.length > 0) {
    const segment = pending.shift();
    if (segment === ".") continue;
    if (segment === "..") {
      if (done.length === 0) return { refused: "outside_project_root" };
      done.pop();
      isDirectory = true;
      continue;
    }
    const candidate = [...done, segment];
    const rule = protectedPathRule(candidate.join("/"));
    if (rule) return { refused: rule };
    const abs = path.join(realRoot, ...candidate);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch (err) {
      if (!err || err.code !== "ENOENT") return { refused: "realpath_failed" };
      const rest = path.posix.normalize([...candidate, ...pending].join("/"));
      if (rest === "." || rest === ".." || rest.startsWith("../")) return { refused: "outside_project_root" };
      const restRule = protectedPathRule(rest);
      if (restRule) return { refused: restRule };
      return { rel: rest, isDirectory: false };
    }
    if (!stat.isSymbolicLink()) {
      done.push(segment);
      isDirectory = stat.isDirectory();
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) return { refused: "symlink_loop" };
    const text = String(fs.readlinkSync(abs, "utf8"));
    if (text === "") return { refused: "realpath_failed" };
    if (path.isAbsolute(text)) {
      const base = [realRoot, lexicalRoot].find((r) => text === r || text.startsWith(`${r}${path.sep}`));
      if (!base) return { refused: "outside_project_root" };
      done.length = 0;
      pending.unshift(...splitLink(text.slice(base.length)));
    } else {
      pending.unshift(...splitLink(text));
    }
  }
  return { rel: done.join("/"), isDirectory };
}

/**
 * { allowed: true, reason: "allowed" } only for an in-root path that matches no protected rule,
 * by its own name and by every name met while resolving its symlinks (resolveUnprotected). Every
 * other outcome is allowed: false, and no outcome depends on whether a protected file exists.
 */
export function contentEgressDecision(projectRoot, filePath) {
  try {
    if (typeof projectRoot !== "string" || projectRoot.trim() === "") return { allowed: false, reason: "no_project_root" };
    if (typeof filePath !== "string" || filePath.trim() === "") return { allowed: false, reason: "invalid_path" };
    if (path.isAbsolute(filePath)) return { allowed: false, reason: "absolute_path" };
    const root = path.resolve(projectRoot);
    const abs = path.resolve(root, filePath);
    const rel = path.relative(root, abs);
    if (isOutside(rel)) return { allowed: false, reason: "outside_project_root" };
    const byName = protectedPathRule(toPosix(rel));
    if (byName) return { allowed: false, reason: byName };
    // Existence-independent (amendment 2026-12-23): no realpath of the target. A dangling link, an
    // ENOENT under a linked protected directory or an ENOTDIR through a linked protected file no
    // longer turns into allowed; the link text is judged by name before anything is followed.
    const resolved = resolveUnprotected(root, toPosix(rel));
    if (resolved.refused) return { allowed: false, reason: resolved.refused };
    if (resolved.rel === "") return { allowed: false, reason: "outside_project_root" };
    return { allowed: true, reason: "allowed" };
  } catch {
    return { allowed: false, reason: "classification_failed" };
  }
}

/**
 * The decision for a plan step path (QA round 3). A plan step may name its target by an absolute
 * path. The step path is resolved against the project root the way the caller reads it (path.resolve,
 * or path.join when join is true), and contentEgressDecision judges the root-relative form, so an
 * ordinary in-root absolute target behaves as today. A path that resolves outside the root, or whose
 * relative form cannot be computed, is refused. contentEgressDecision itself still refuses every
 * absolute path; symlink and realpath handling stay inside it.
 */
export function planPathEgressDecision(projectRoot, stepPath, { join = false } = {}) {
  try {
    if (typeof projectRoot !== "string" || projectRoot.trim() === "") return { allowed: false, reason: "no_project_root" };
    if (typeof stepPath !== "string" || stepPath.trim() === "") return { allowed: false, reason: "invalid_path" };
    const root = path.resolve(projectRoot);
    const fsPath = join ? path.resolve(path.join(projectRoot, stepPath)) : path.resolve(root, stepPath);
    const rel = path.relative(root, fsPath);
    if (isOutside(rel)) return { allowed: false, reason: "outside_project_root" };
    return contentEgressDecision(projectRoot, toPosix(rel));
  } catch {
    return { allowed: false, reason: "classification_failed" };
  }
}
