// CREATE FILE: packages/rag/src/dotenv-family.mjs
import path from "path";
import fs from "fs";

/**
 * The .env* floor of runExhaustiveSearch (backlog.fix.agent-read-tools-honor-read-policy, which folded
 * backlog.fix.exhaustive-search-refuses-dotenv-files). It lives in this leaf module rather than in
 * tools.mjs so tools.mjs stays within the unit tier's large-module threshold
 * (tests/unit/unit-tier-purity.test.mjs AC5 rule (b)). tools.mjs imports both functions and re-exports
 * isDotenvFamilyPath. This file is in GUARD_PATHS (packages/mcp-rks/src/shared/guard-surface.mjs):
 * narrowing it changes what exhaustive search reads. It imports only node built-ins, so it adds no cycle.
 */

const DOTENV_FAMILY_NAME = /^\.env/i;
// The symlink hop cap contentEgressDecision's resolveUnprotected uses (MAX_SYMLINK_HOPS = 40 in
// packages/mcp-rks/src/shared/content-egress-policy.mjs, which packages/rag cannot import).
const DOTENV_LINK_HOP_LIMIT = 40;

/** True when any segment of a path (split on / or \) starts with ".env" (case-insensitive). */
export function hasDotenvSegment(p) {
  return String(p).split(/[\\/]+/).some((seg) => DOTENV_FAMILY_NAME.test(seg));
}

/**
 * True when a path is in the .env* family: every name the caller's .env* Read deny covers,
 * .env.example / .env.sample / .env.template and .envrc included. runExhaustiveSearch refuses such a
 * scope and never reads such an entry. Never throws. It is true when the typed basename starts with
 * ".env", when the basename of the realpath does, when any segment of the path from the link's real
 * directory to its real target does (a target under a .env* directory reached through a symlinked
 * directory), or when the link text of ANY hop of a symlink chain has a .env* segment. The chain is
 * followed hop by hop with readlink, up to DOTENV_LINK_HOP_LIMIT hops, whether or not it dangles, so
 * whether a .env* target exists never changes the answer, however many hops the chain has. A path that
 * is not a link, whose link cannot be read, or whose chain loops or exceeds the cap without naming a
 * .env* segment is false here: such a chain can never be opened, and both entrances refuse it through
 * contentEgressDecision's symlink_loop.
 */
export function isDotenvFamilyPath(filePath) {
  if (DOTENV_FAMILY_NAME.test(path.basename(filePath))) return true;
  let real = null;
  try { real = fs.realpathSync(filePath); } catch { real = null; }
  if (real !== null) {
    if (DOTENV_FAMILY_NAME.test(path.basename(real))) return true;
    let fromDir = null;
    try { fromDir = fs.realpathSync(path.dirname(filePath)); } catch { fromDir = null; }
    if (fromDir !== null && hasDotenvSegment(path.relative(fromDir, real))) return true;
  }
  let current = filePath;
  for (let hop = 0; hop < DOTENV_LINK_HOP_LIMIT; hop++) {
    let linkText;
    try { linkText = String(fs.readlinkSync(current)); } catch { return false; }
    if (hasDotenvSegment(linkText)) return true;
    let dir = path.dirname(current);
    try { dir = fs.realpathSync(dir); } catch { /* a missing parent is resolved lexically */ }
    current = path.resolve(dir, linkText);
  }
  return false;
}
