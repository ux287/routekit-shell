#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Redirect read/discovery Bash → Research Agent
 *
 * Bash cannot be blanket-redirected the way the shell is, so this hook is
 * deny-by-default and admits nothing by its first word:
 *   - recognized read/discovery commands (cat, grep, find, …) are handed off to
 *     the Research Agent so file inspection stays grounded;
 *   - everything else is denied: git in every form; build, test and
 *     package-manager commands (node, npm, npx, pnpm, yarn, tsc, vitest, eslint,
 *     prettier and the project's testCommand); and any command containing shell
 *     control / chaining metacharacters.
 *
 * Why nothing is admitted: Claude Code runs the file named by CLAUDE_ENV_FILE as
 * shell code before each Bash command, and a PreToolUse hook is not given that
 * file. The hook therefore cannot see the exports, functions, PATH or git config
 * an admitted command would run with, so it cannot establish that the command
 * runs no other program. git run by an rks Governor (rks_git_state, rks_agent_git,
 * /ship) runs inside the rks MCP server process instead, and tests and builds run
 * through rks_exec (story testFiles, run_command steps).
 * @see backlog.fix.child-bash-git-unseen-environment-fail-closed
 *
 * This closes the bash-shaped hole in the read boundary: without it, `cat file`
 * or `grep pat file` bypass the redirected Read/Grep TOOLS entirely. It is the
 * secondary part of backlog.fix.child-bash-read-boundary-bypass and only matters
 * once hook registrations resolve to their tiered paths (the primary fix).
 *
 * Classification is anchored on the LEADING word (never a substring) and any
 * UNQUOTED shell metacharacter (or ambiguous quoting) rejects the command outright,
 * so a leading word cannot smuggle a second command ("npm run x && cat
 * secrets" → denied). Words are read quote-aware via scanShellWords; a metacharacter
 * inside balanced quotes is honored only for read verbs and for a git command in
 * which every global option before the subcommand is on the permitted list
 * (GIT_GLOBAL_OPTS_ALLOWLIST; backlog.fix.child-bash-git-shell-exec-bypass, which
 * replaced the denylist of backlog.fix.bash-metachar-check-quote-aware, D2).
 *
 * A git command that can reach a shell is denied with kind git-exec: a global option
 * outside GIT_GLOBAL_OPTS_ALLOWLIST (-c, --config-env, --exec-path, --attr-source, …),
 * a subcommand outside GIT_SUBCOMMAND_ALLOWLIST (closes aliases and git config), an
 * exec-taking or file-writing long option, or rebase short -x
 * (backlog.fix.child-bash-git-shell-exec-bypass). Every git command that no earlier
 * check denies (first word git, or a basename of git or git.exe in any case), a git
 * command whose quoted metacharacters were accepted above included, is denied with
 * kind git-unseen-environment, so git-write, git-exec, protected-config and
 * git-history keep naming the more specific reason.
 *
 * Active-scope-aware "read within the current scope" allowance is intentionally
 * deferred to the future conditional-allow iteration; under guardrails-off
 * (where active scope lives) this hook already exits early.
 *
 * Output mechanism:
 *   Exit 0 + no output = allow
 *   Exit 0 + JSON hookSpecificOutput = deny with redirect via additionalContext
 *
 * @see backlog.fix.child-bash-read-boundary-bypass
 */
import path from "path";
import { fileURLToPath } from "url";

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. Top-level await keeps the exported functions synchronous.
// @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nredirect-read-bash-to-agent: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let scanShellWords;
try {
  ({ scanShellWords } = await import("../lib/shell-words.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/shell-words.mjs");
}
if (typeof scanShellWords !== "function") denyOnModuleLoadFailure("lib/shell-words.mjs");
let readHookInput, getProjectId, appendTelemetry, emitGuardrailBump,
  buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
  isResearchAgentOutage, emitOutageFallthrough, isKeyless, maskSecretWords;
try {
  ({
    readHookInput, getProjectId, appendTelemetry, emitGuardrailBump,
    buildRedirectOutput, denyWithRedirect, isGuardrailsOff, PROJECT_DIR,
    isResearchAgentOutage, emitOutageFallthrough, isKeyless, maskSecretWords,
  } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if (
  [readHookInput, getProjectId, appendTelemetry, emitGuardrailBump, buildRedirectOutput, denyWithRedirect,
    isGuardrailsOff, isResearchAgentOutage, emitOutageFallthrough, isKeyless, maskSecretWords]
    .some((f) => typeof f !== "function")
  || typeof PROJECT_DIR !== "string"
) denyOnModuleLoadFailure("system/hook-output.mjs");

// Shared protected rks paths, loaded by a GUARDED dynamic import (never a static one): a hooks tree
// that has this hook but not the lib (version skew) must not lose the whole hook. A rejected import,
// or a module whose path lists are not arrays, is a load failure, and classifyBashCommand then
// classifies fail-closed (see protectedConfigCheck). Top-level await keeps classifyBashCommand sync.
// @see backlog.fix.child-bash-protected-rks-config-write-routes
let PROTECTED_LIB = null;
try {
  const mod = await import("../lib/protected-rks-paths.mjs");
  if (
    Array.isArray(mod.PROTECTED_CONFIG_PATHS) && Array.isArray(mod.PROTECTED_STATE_PATHS)
    && typeof mod.protectedPathsNamedIn === "function" && typeof mod.pathspecProtectedPaths === "function"
    && typeof mod.protectedPathsAnchoredIn === "function"
  ) {
    PROTECTED_LIB = mod;
  }
} catch {
  PROTECTED_LIB = null;
}

// Commands admitted to run directly by their first word: none. git and the build, test and
// package-manager commands (node, npm, npx, pnpm, yarn, tsc, vitest, eslint, prettier) do not run
// directly in child Bash, because each would run after the CLAUDE_ENV_FILE contents this hook is not
// given (see the file header). Tests run through rks_exec from the story's testFiles; builds,
// installs and scripts are run_command steps executed by rks_exec. Kept, empty, so the ALLOWLIST
// export stays stable; classifyBashCommand does not consult it.
// @see backlog.fix.child-bash-git-unseen-environment-fail-closed
const ALLOWLIST_TOKENS = new Set([]);

// Read-only view over ALLOWLIST_TOKENS. An importer can test membership and iterate, but
// cannot widen the live allowlist. Object.freeze on a Set would NOT achieve this: it freezes
// own properties, not the Set's entries, so .add() would still mutate it.
export const ALLOWLIST = Object.freeze({
  has: (token) => ALLOWLIST_TOKENS.has(token),
  get size() { return ALLOWLIST_TOKENS.size; },
  [Symbol.iterator]: () => ALLOWLIST_TOKENS.values(),
});

// Recognized read/discovery commands — denied from running directly, but handed
// off to the Research Agent (grounded inspection) rather than a bare deny.
const READ_COMMANDS = new Set([
  "cat", "less", "more", "head", "tail", "tac", "nl",
  "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "find", "fd", "ls", "tree", "stat",
  "sed", "awk", "cut", "sort", "uniq", "wc", "column",
  "od", "xxd", "strings", "hexdump", "diff", "view",
]);

// Research-Agent outage fallthrough: the ONLY verbs that may run directly under a fresh outage
// breadcrumb. Exact-string match on the dequoted leading word (no basename, no path form, no case
// folding). Deliberately excludes every other READ_COMMANDS verb: sed -i, sort -o, uniq <in> <out>,
// tree -o, xxd -r write files; rg --pre, fd -x/--exec run commands; the rest add nothing a
// diagnosis needs. cat, grep, head, tail and ls have no write or exec option in GNU or BSD form,
// so no flag filter is applied to them; any verb added here must re-justify that or add a filter.
// Module-private and never exported, so no importer can widen it (a frozen Set is still mutable).
// @see backlog.fix.outage-fallthrough-bash-verb-allowlist
const OUTAGE_FALLTHROUGH_VERBS = new Set(["cat", "grep", "find", "head", "tail", "ls"]);

// Secret-bearing path names (backlog.fix.read-hooks-refuse-secret-bearing-paths). The rules and the
// matching mirror protectedPathRule in packages/mcp-rks/src/shared/content-egress-policy.mjs, which
// mirrors the Read deny rules in the shell's .claude/settings.json: case-insensitive, an NFKD fold,
// and each segment also cut at its first ":" and stripped of trailing dots and spaces. Names only, no
// file system access, so the answer never depends on whether the file exists. A path inside the
// project is judged by its project-relative form, any other path by its absolute form. A control
// character, a backslash on POSIX, or any thrown error answers true (fail closed).
const SECRET_BASENAMES = [".mcp.json", ".npmrc", ".pypirc"];
const SECRET_BASENAME_PREFIXES = [".env", ".dev.vars", "credentials"];
const SECRET_EXTENSIONS = [".pem", ".key"];
const SECRET_DIRECTORIES = ["secrets", "credentials", ".aws", ".ssh"];
const SECRET_PATH_SUFFIXES = ["config/database.yml", "config/credentials.json"];

function secretRuleMatches(segments) {
  const base = segments[segments.length - 1] || "";
  if (segments.some((s) => /~\d/.test(s))) return true;
  if (SECRET_BASENAMES.includes(base)) return true;
  if (SECRET_BASENAME_PREFIXES.some((p) => base.startsWith(p))) return true;
  if (SECRET_EXTENSIONS.some((e) => base.endsWith(e))) return true;
  if (segments.some((s) => SECRET_DIRECTORIES.includes(s))) return true;
  const joined = segments.join("/");
  return SECRET_PATH_SUFFIXES.some((x) => joined === x || joined.endsWith(`/${x}`));
}

export function isSecretBearingPath(p, projectDir) {
  try {
    if (typeof p !== "string" || p === "") return false;
    if (/[\u0000-\u001f\u007f]/.test(p)) return true;
    if (path.sep === "/" && p.includes("\\")) return true;
    const root = path.resolve(projectDir);
    const abs = path.resolve(root, p);
    const rel = path.relative(root, abs);
    const outside = rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    const segments = (outside ? abs : rel).split(path.sep).filter(Boolean);
    const lower = (s) => s.toLowerCase();
    const folded = (s) => s.normalize("NFKD").replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, "").toUpperCase().toLowerCase();
    const stripped = (s) => s.split(":")[0].replace(/[. ]+$/, "");
    for (const fold of [lower, folded]) {
      const names = segments.map(fold).join("/").split("/").filter(Boolean);
      for (const candidate of [names, names.map(stripped).filter(Boolean)]) {
        if (secretRuleMatches(candidate)) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Pure, never throws. Given the DEQUOTED words of a command that isOutageSafeReadCommand admits, true
 * when running it directly could read a secret-bearing file: a word after the verb names one
 * (isSecretBearingPath), holds a glob character the shell would expand to a name this hook never sees,
 * or, for grep, asks for a recursive search (a short-option word holding r or R, or any word
 * containing "recurs"). A non-array, a non-string word or any exception answers true.
 * @see backlog.fix.read-hooks-refuse-secret-bearing-paths
 */
export function outageWordsReachSecret(words, projectDir = PROJECT_DIR) {
  try {
    if (!Array.isArray(words)) return true;
    const verb = words[0];
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (typeof w !== "string") return true;
      if (/[*?[]/.test(w)) return true;
      if (isSecretBearingPath(w, projectDir)) return true;
      if (verb === "grep" && (/^-[A-Za-z]*[rR]/.test(w) || w.includes("recurs"))) return true;
    }
    return false;
  } catch {
    return true;
  }
}

// find primaries that write, delete or execute. Any word equal to or starting with one of these
// denies (startsWith covers -fprint0/-fprintf; -exec also over-denies -executable, accepted).
const FIND_WRITE_EXEC_PRIMARIES = Object.freeze([
  "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls",
]);

/**
 * Pure, no I/O, never throws. Given the DEQUOTED words (scanShellWords(...).words) of a command,
 * true only when it may run directly under a Research-Agent outage: words[0] is exactly one of
 * OUTAGE_FALLTHROUGH_VERBS and, for find, no word equals or starts with a write/exec primary.
 * Any non-array, empty array, non-string word or exception → false (fail closed).
 * @see backlog.fix.outage-fallthrough-bash-verb-allowlist
 */
export function isOutageSafeReadCommand(words) {
  try {
    if (!Array.isArray(words)) return false;
    const len = words.length;
    if (typeof len !== "number" || len < 1) return false;
    const list = [];
    for (let i = 0; i < len; i++) {
      const w = words[i];
      if (typeof w !== "string") return false;
      list.push(w);
    }
    const verb = list[0];
    if (!OUTAGE_FALLTHROUGH_VERBS.has(verb)) return false;
    if (verb === "find") {
      for (let i = 1; i < list.length; i++) {
        const w = list[i];
        if (FIND_WRITE_EXEC_PRIMARIES.some((p) => w === p || w.startsWith(p))) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

// git subcommands that write the index or history. A Dispatcher must not run these directly in
// Bash; they go through a Governor (the Ship Governor ad-hoc Path 3, or rks_agent_git), which runs
// git inside the MCP server process and so never reaches this hook. `stage` is git's built-in
// synonym for `add`. User-defined git aliases (e.g. `git ci`) cannot be detected statically.
// @see backlog.fix.child-bash-git-write-verbs-bypass-ship-governor
const GIT_WRITE_SUBCOMMANDS = new Set(["commit", "add", "rm", "stage"]);

// git global options that take their value as the NEXT token when written space-separated.
// The `--opt=value` and attached `-Cpath` forms consume nothing extra.
const GIT_OPTS_WITH_VALUE = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path",
]);

/**
 * Pure, no I/O, never throws. Given the dequoted words (from scanShellWords) of a command whose first token
 * is `git`, returns the git subcommand (the first non-option token after git's global options),
 * or null when there is none.
 */
export function gitSubcommand(tokens) {
  try {
    if (!Array.isArray(tokens)) return null;
    for (let i = 1; i < tokens.length; i++) {
      const t = String(tokens[i]);
      if (t.startsWith("-")) {
        if (GIT_OPTS_WITH_VALUE.has(t)) i++;
        continue;
      }
      return t;
    }
    return null;
  } catch {
    return null;
  }
}

// git global options (before the subcommand) permitted in child Bash. Everything else there is
// denied git-exec: -c (any form), --config-env and --exec-path carry shell through config or an
// alias, and an unknown value-taking option (e.g. --attr-source) would make the subcommand git
// runs differ from the one gitSubcommand reads. Matching is case-exact and name-exact (no
// abbreviation). Every separate-value option here is also in GIT_OPTS_WITH_VALUE, so whenever
// gitGlobalsAllowed passes, gitSubcommand names the word git runs as the subcommand.
// @see backlog.fix.child-bash-git-shell-exec-bypass
const GIT_GLOBAL_OPTS_ALLOWLIST = Object.freeze({
  // -C <path> (separate) or -C<path> (attached).
  dirOption: "-C",
  // Separate (consumes the next word) or = form.
  withValue: new Set(["--git-dir", "--work-tree", "--namespace"]),
  // Exact, no value.
  exact: new Set([
    "--no-pager", "-P", "-p", "--paginate", "--bare", "--no-replace-objects",
    "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
    "--no-optional-locks",
  ]),
});

// git subcommands that pass the git-exec check (D1). A git command that passes every git check is
// still denied, with kind git-unseen-environment: no git command runs in child Bash.
// Fail-closed: anything else, including
// every alias (an alias cannot shadow a builtin, so none of these can be one), is denied git-exec.
// Deliberately absent: config, clone, init, submodule, bisect, difftool, mergetool, filter-branch,
// archive, daemon, instaweb, hook, credential, send-email, grep, help, ls-remote.
const GIT_SUBCOMMAND_ALLOWLIST = new Set([
  "am", "apply", "blame", "branch", "cat-file", "checkout", "cherry", "cherry-pick", "commit-tree",
  "describe", "diff", "fetch", "for-each-ref", "format-patch", "log", "ls-files", "ls-tree",
  "merge", "merge-base", "mv", "pull", "push", "range-diff", "rebase", "reflog", "remote", "reset",
  "restore", "rev-list", "rev-parse", "revert", "shortlog", "show", "show-ref", "stash", "status",
  "switch", "symbolic-ref", "tag", "version", "worktree",
]);

// Long options (after the subcommand) that take a command or write a chosen file. Matched two-way
// by prefix (d.startsWith(n) || n.startsWith(d)) so unambiguous abbreviations (--upl, --outp) and
// longer names (--output-directory) are both denied; the latter is accepted fail-closed friction.
const GIT_EXEC_LONG_OPTS = [
  "upload-pack", "receive-pack", "exec", "config", "template", "open-files-in-pager", "output",
];

/**
 * Pure, no I/O, never throws. Index of the git subcommand in `words` (same skip rule as
 * gitSubcommand), or -1 when there is none.
 */
function gitSubcommandIndex(words) {
  for (let i = 1; i < words.length; i++) {
    const t = String(words[i]);
    if (t.startsWith("-")) {
      if (GIT_OPTS_WITH_VALUE.has(t)) i++;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * Pure, no I/O, never throws. True only when every word starting with `-` between `git` and the
 * subcommand is on GIT_GLOBAL_OPTS_ALLOWLIST. Read by both the git-exec check and the quote
 * relaxation, so no global option can pass one gate and fail the other. On exception: false.
 */
function gitGlobalsAllowed(words) {
  try {
    const { dirOption, withValue, exact } = GIT_GLOBAL_OPTS_ALLOWLIST;
    for (let i = 1; i < words.length; i++) {
      const t = String(words[i]);
      if (!t.startsWith("-")) return true;
      if (t === dirOption || withValue.has(t)) { i++; continue; }
      if (t.startsWith(dirOption)) continue;
      if ([...withValue].some((o) => t.startsWith(`${o}=`))) continue;
      if (exact.has(t)) continue;
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure, no I/O, never throws. True when a git command (dequoted words, words[0] === "git") can
 * reach a shell or write a chosen file: a global option off GIT_GLOBAL_OPTS_ALLOWLIST, a
 * subcommand off GIT_SUBCOMMAND_ALLOWLIST, an exec-taking or file-writing long option after the
 * subcommand, or rebase short -x. On exception: true (deny).
 */
function gitCanReachShell(words) {
  try {
    if (!gitGlobalsAllowed(words)) return true;
    const idx = gitSubcommandIndex(words);
    if (idx === -1) return false;
    const sub = String(words[idx]);
    if (!GIT_SUBCOMMAND_ALLOWLIST.has(sub)) return true;
    for (let i = idx + 1; i < words.length; i++) {
      const t = String(words[i]);
      if (t.startsWith("--")) {
        const n = t.slice(2).split("=")[0];
        if (n && GIT_EXEC_LONG_OPTS.some((d) => d.startsWith(n) || n.startsWith(d))) return true;
      } else if (sub === "rebase" && t.startsWith("-") && t.includes("x")) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

// git subcommands that change history, refs or remotes in every form. They are denied in child
// Bash with kind git-history and route to /ship, /ops (rks_promote), /release (rks_release),
// rks_agent_git or the user's own terminal. @see backlog.fix.child-bash-git-history-remote-verbs-ungoverned
const GIT_HISTORY_SUBCOMMANDS = new Set([
  "push", "pull", "fetch", "merge", "rebase", "reset", "revert", "cherry-pick", "commit-tree",
]);
// Read-only flags of git branch. Any other flag, or a positional word without --list/-l, is a
// write form (create, delete, rename, copy, upstream) or unrecognised, and denies git-history.
const GIT_BRANCH_READ_FLAGS = new Set([
  "--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current",
  "--color", "--no-color",
]);

/**
 * Pure, no I/O, never throws. True when a git command (dequoted words, words[0] === "git") changes
 * history, refs or remotes: an always-denied subcommand, or a dual-mode subcommand (branch, tag,
 * remote, stash, reflog, worktree, symbolic-ref) outside its enumerated read forms, or a ref-creating
 * checkout/switch form. Fail-closed: a form that cannot be classified as a read is a change. On
 * exception: true (deny).
 */
function gitChangesHistory(words) {
  try {
    const idx = gitSubcommandIndex(words);
    if (idx === -1) return false;
    const sub = String(words[idx]);
    const rest = words.slice(idx + 1).map(String);
    const isFlag = (w) => w.startsWith("-");
    const positionals = rest.filter((w) => !isFlag(w));
    if (GIT_HISTORY_SUBCOMMANDS.has(sub)) return true;
    switch (sub) {
      case "branch": {
        if (rest.every((w) => GIT_BRANCH_READ_FLAGS.has(w))) return false;
        const listing = rest.includes("--list") || rest.includes("-l");
        // With --list/-l, positional words are patterns; every flag must still be a read flag.
        return !(listing && rest.every((w) => !isFlag(w) || GIT_BRANCH_READ_FLAGS.has(w)));
      }
      case "tag": {
        if (rest.length === 0) return false;
        const listing = rest.includes("--list") || rest.includes("-l");
        return !(listing && rest.every((w) => !isFlag(w) || w === "--list" || w === "-l"));
      }
      case "remote":
        if (rest.length === 0) return false;
        if (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) return false;
        if (rest.length === 2 && rest[0] === "get-url" && !isFlag(rest[1])) return false;
        return true;
      case "stash":
        return !(rest[0] === "list" || rest[0] === "show");
      case "reflog":
        return !(rest.length === 0 || rest[0] === "show" || rest[0] === "exists");
      case "worktree":
        return rest[0] !== "list";
      case "symbolic-ref":
        return !(positionals.length === 1
          && rest.filter(isFlag).every((w) => w === "-q" || w === "--quiet" || w === "--short"));
      case "checkout":
      case "switch": {
        const shortLetters = sub === "checkout" ? ["b", "B", "t"] : ["c", "C", "t"];
        const longNames = sub === "checkout"
          ? ["--orphan", "--track", "--guess"]
          : ["--orphan", "--create", "--force-create", "--track", "--guess"];
        const dashDash = rest.indexOf("--");
        const head = dashDash === -1 ? rest : rest.slice(0, dashDash); // pathspecs follow --
        for (const w of head) {
          if (longNames.some((n) => w === n || w.startsWith(`${n}=`))) return true;
          if (/^-[^-]/.test(w) && shortLetters.some((ch) => w.slice(1).includes(ch))) return true;
        }
        // Pathspec mode (`[<tree-ish>] -- <paths>`) never creates a branch.
        if (dashDash !== -1 && dashDash < rest.length - 1) return false;
        if (!head.some((w) => !isFlag(w))) return false;
        // A named target can DWIM-create a local branch from a same-named remote-tracking branch
        // (checkout.guess / switch --guess default on). The text cannot prove the name is an existing
        // local branch, so it is a change unless guessing is off or HEAD is explicitly detached.
        const detached = head.includes("--detach")
          || (sub === "switch" && head.some((w) => /^-[^-]/.test(w) && w.slice(1).includes("d")));
        return !(head.includes("--no-guess") || detached);
      }
      default:
        return false;
    }
  } catch {
    return true;
  }
}

/**
 * Pure, no I/O. D2: whether a command whose only metacharacters are inside balanced quotes may
 * proceed past the metacharacter check. Only read verbs (redirected, never run) and a git command
 * in which every global option before the subcommand is on the permitted list (gitGlobalsAllowed
 * over GIT_GLOBAL_OPTS_ALLOWLIST, the same predicate the git-exec check uses) qualify; every other
 * verb, build and test tools included, keeps the metacharacter denial. A git command that passes
 * here is still denied by a later git check (git-unseen-environment at the latest).
 */
function quoteRelaxationApplies(words) {
  const token = words[0];
  if (READ_COMMANDS.has(token)) return true;
  if (token === "git") return gitGlobalsAllowed(words);
  return false;
}

// git subcommands whose written paths cannot be read off the command line (they live in the patch).
const GIT_PATCH_SUBCOMMANDS = new Set(["apply", "am"]);
// git subcommands whose pathspecs can overwrite working-tree files with another version.
const GIT_PATHSPEC_SUBCOMMANDS = new Set(["checkout", "restore"]);

/**
 * Pure, never throws. The directory git resolves pathspecs against: projectDir, moved by each
 * `-C <dir>` / `-C<dir>` global option before the subcommand (successive -C options compound).
 */
function gitBaseDir(words, idx, projectDir) {
  let base = path.resolve(projectDir);
  try {
    for (let i = 1; i < idx; i++) {
      const t = String(words[i]);
      if (t === "-C") { base = path.resolve(base, String(words[i + 1] ?? "")); i++; continue; }
      if (t.startsWith("-C")) { base = path.resolve(base, t.slice(2)); continue; }
      if (GIT_OPTS_WITH_VALUE.has(t)) i++;
    }
  } catch {
    // keep the last resolved base
  }
  return base;
}

const GLOB_CHARS = /[*?[]/;

/**
 * Pure, never throws. Whether ONE path segment written as a glob (`*`, `?`, `[...]`) can match the
 * name `name`, case-insensitively. Dotfile semantics (the default of shell pathname expansion and
 * of common tool glob libraries): a segment whose first character is a wildcard never matches a
 * name starting with `.`. A segment without glob characters must equal the name.
 */
function globSegmentMatches(seg, name) {
  try {
    const s = String(seg);
    const n = String(name);
    if (!GLOB_CHARS.test(s)) return s.toLowerCase() === n.toLowerCase();
    if (n.startsWith(".") && !s.startsWith(".")) return false;
    let re = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === "*") { re += "[^/]*"; continue; }
      if (c === "?") { re += "[^/]"; continue; }
      if (c === "[") {
        const close = s.indexOf("]", i + 2);
        if (close !== -1) {
          let body = s.slice(i + 1, close);
          if (body.startsWith("!")) body = `^${body.slice(1)}`;
          re += `[${body.replace(/\\/g, "\\\\")}]`;
          i = close;
          continue;
        }
      }
      re += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
    return new RegExp(`^${re}$`, "i").test(n);
  } catch {
    return true;
  }
}

/**
 * Pure, never throws. Every index into the glob segments `pat` at which the directory segments
 * `dir` have been consumed in full (`**` spans zero or more non-dot segments). Used to place the
 * project root inside an absolute or `..`-reaching glob such as `../*\/.r*`.
 */
function globRootPositions(pat, dir) {
  const out = new Set();
  const seen = new Set();
  const walk = (i, j) => {
    const key = `${i},${j}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (j === dir.length) { out.add(i); return; }
    if (i === pat.length) return;
    if (pat[i] === "**") {
      walk(i + 1, j);
      if (!dir[j].startsWith(".")) walk(i, j + 1);
      return;
    }
    if (globSegmentMatches(pat[i], dir[j])) walk(i + 1, j + 1);
  };
  walk(0, 0);
  return [...out];
}

/**
 * Pure apart from the module-load state; throws only on a lib fault (the caller fails closed).
 * Protected paths ONE argument word of a non-read command may reach, resolved against baseDir
 * (the project root, or the -C directory for git) and judged relative to projectDir:
 *   - no glob character: the word resolves (case-insensitive, `./`, trailing `/`, `.`/`..` and
 *     absolute forms tolerated) to a protected path, or to a protected ancestor directory other than
 *     the project root (.rks, .rks/rag, .rks/telemetry, .routekit; derived from the lib lists).
 *   - a glob: after `.`/`..` normalisation and placing the project root in it, its first segment
 *     relative to the root (leading `**` segments skipped) can match a protected top directory
 *     under dotfile semantics. That covers a literal prefix inside .rks/ or .routekit/
 *     (`.rks/*.json`) and a first-segment wildcard (`.r*`, `.rks*`, `.?ks`, `.[r]ks`).
 * The project root itself, a directory above it, and root-level globs whose first segment starts
 * with a wildcard (`*.json`, `**\/*.json`, `src/**\/*.ts`) are not denied: see the residual note on
 * protectedConfigCheck.
 * @see backlog.fix.child-bash-protected-dir-arg-write-bypass
 */
function argProtectedPaths(word, projectDir, baseDir) {
  const w = String(word ?? "").replace(/\\/g, "/");
  if (!w) return [];
  const all = [...PROTECTED_LIB.PROTECTED_CONFIG_PATHS, ...PROTECTED_LIB.PROTECTED_STATE_PATHS].map(String);
  const topDirs = [...new Set(all.map((p) => p.split("/")[0]))];
  const under = (dir) => all.filter((p) => p.startsWith(`${dir}/`));
  const root = path.resolve(projectDir);
  const resolved = path.resolve(root, baseDir, w);
  if (!GLOB_CHARS.test(w)) {
    const rel = path.relative(root, resolved).split(path.sep).join("/").toLowerCase();
    if (!rel || rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) return [];
    if (all.includes(rel)) return [rel];
    // A directory entry (trailing slash) covers the directory itself and every path under it.
    // backlog.fix.protect-rks-state-and-mcp-json-every-posture
    const dirHits = all.filter((p) => p.endsWith("/") && (rel === p.slice(0, -1) || rel.startsWith(p)));
    if (dirHits.length) return dirHits;
    return under(rel);
  }
  const split = (p) => p.split(path.sep).filter(Boolean);
  const hits = new Set();
  for (const pos of globRootPositions(split(resolved), split(root))) {
    const rest = split(resolved).slice(pos);
    while (rest[0] === "**") rest.shift();
    if (!rest.length) continue;
    for (const top of topDirs) {
      if (!globSegmentMatches(rest[0], top)) continue;
      for (const p of under(top)) hits.add(p);
      // A top-level file entry (no slash) is reached by the glob segment itself.
      if (all.includes(top)) hits.add(top);
    }
  }
  return [...hits];
}

// Sub-token delimiters inside ONE argument word: whitespace (a quoted word keeps its spaces), quote,
// paren, comma, `=`, `:` and `;`. Glob characters are NOT delimiters, so a glob reaches
// argProtectedPaths whole. @see backlog.fix.child-bash-protected-path-precision
const SUBTOKEN_DELIMS = /[\s'"(),=:;]+/;

/** Pure; never throws. The non-empty sub-tokens of one argument word. */
function subTokens(word) {
  return String(word ?? "").split(SUBTOKEN_DELIMS).filter(Boolean);
}

/**
 * Pure apart from the module-load state; throws only on a lib fault (the caller fails closed).
 * Protected paths whose lib fragment BEGINS the sub-token (protectedPathsAnchoredIn). An option
 * sub-token (`-f.rks/...`, `--x`) is also tested with its leading dashes, and with its leading
 * dashes plus one option letter, removed, so an attached short-option value is still reached.
 */
function anchoredProtectedPaths(sub) {
  const s = String(sub);
  const forms = [s];
  if (s.startsWith("-")) forms.push(s.replace(/^-+/, ""), s.replace(/^-+[A-Za-z]/, ""));
  const hits = new Set();
  for (const f of forms) for (const p of PROTECTED_LIB.protectedPathsAnchoredIn(f)) hits.add(p);
  return [...hits];
}

/**
 * Pure apart from the module-load state; never throws. Every argument word of a non-read command
 * other than git checkout / git restore, each `--opt=value` / `x=value` value part, each sub-token
 * of the word (subTokens), and for git the global-option values (-C aware) checked through
 * argProtectedPaths.
 */
function argumentProtectedPaths(tokens, idx, projectDir) {
  const hits = new Set();
  const check = (w, base) => {
    const s = String(w);
    if (!s.startsWith("-")) for (const p of argProtectedPaths(s, projectDir, base)) hits.add(p);
    const eq = s.indexOf("=");
    if (eq !== -1) for (const p of argProtectedPaths(s.slice(eq + 1), projectDir, base)) hits.add(p);
    for (const sub of subTokens(s)) {
      if (!sub.startsWith("-")) for (const p of argProtectedPaths(sub, projectDir, base)) hits.add(p);
    }
  };
  const root = path.resolve(projectDir);
  if (tokens[0] !== "git") {
    for (let i = 1; i < tokens.length; i++) check(tokens[i], root);
    return hits;
  }
  const end = idx === -1 ? tokens.length : idx;
  for (let i = 1; i < end; i++) {
    const t = String(tokens[i]);
    // A global option's value resolves against the directory in effect BEFORE that option.
    const base = gitBaseDir(tokens, i, projectDir);
    if (GIT_OPTS_WITH_VALUE.has(t)) {
      if (i + 1 < end) check(tokens[i + 1], base);
      i++;
      continue;
    }
    if (t.startsWith("-C") && t.length > 2) { check(t.slice(2), base); continue; }
    check(t, base);
  }
  if (idx !== -1) {
    const base = gitBaseDir(tokens, idx, projectDir);
    for (let i = idx + 1; i < tokens.length; i++) check(tokens[i], base);
  }
  return hits;
}

/**
 * Pure apart from the module-load state; never throws. The protected rks config check for a
 * NON-read leading verb (a READ_COMMANDS verb returns null and keeps its redirect/read kind,
 * ARCH Item 11). Returns a protected-config deny result or null.
 *   - git apply / git am: always denied (the patch, not the command, names the files).
 *   - git checkout / git restore: denied when the command text names a protected path (lib
 *     substring fragment rule), or when a pathspec word may reach one (., a protected directory, a
 *     glob, pathspec magic, or a path resolving to a member, -C aware).
 *   - any other verb: denied when a word's sub-token (split on whitespace, quote, paren, comma, `=`,
 *     `:` and `;`) BEGINS with a protected fragment (anchored, so a client file such as
 *     src/<fragment> is not denied), or resolves to a protected path as below.
 *     @see backlog.fix.child-bash-protected-path-precision
 *   - every other verb, git read verbs included (read-only git naming a protected path stays
 *     denied, by user decision): also denied when an argument word, or the value part of an
 *     --opt=value word, resolves to a protected path, a protected ancestor directory other than
 *     the project root, or a glob that can reach a protected top directory (argProtectedPaths).
 *     Residual, accepted (backlog.fix.child-bash-protected-dir-arg-write-bypass, Out of scope):
 *     the project root (`npx prettier --write .`), a directory above it, and a bare leading
 *     `*`/`**` glob expanded by a tool with dotfiles enabled can still reach .rks/ and .routekit/;
 *     denying them would block ordinary toolchain use.
 *   - lib not loaded: fail closed. git apply/am/checkout/restore in any form, and any command
 *     whose text contains .rks, .routekit or .mcp.json, are denied.
 * @see backlog.fix.child-bash-protected-rks-config-write-routes
 * @see backlog.fix.child-bash-protected-dir-arg-write-bypass
 */
function protectedConfigCheck(tokens, text, projectDir) {
  const token = tokens[0];
  if (READ_COMMANDS.has(token)) return null;
  const idx = token === "git" ? gitSubcommandIndex(tokens) : -1;
  const sub = idx === -1 ? null : String(tokens[idx]);
  const deny = (paths, extra = {}) => ({ action: "deny", kind: "protected-config", paths, ...extra });
  if (!PROTECTED_LIB) {
    if (sub && (GIT_PATCH_SUBCOMMANDS.has(sub) || GIT_PATHSPEC_SUBCOMMANDS.has(sub))) {
      return deny([], { gitOp: sub, libUnavailable: true });
    }
    const lower = String(text).toLowerCase().replace(/\\/g, "/");
    if (lower.includes(".rks") || lower.includes(".routekit") || lower.includes(".mcp.json")) return deny([], { libUnavailable: true });
    return null;
  }
  try {
    if (sub && GIT_PATCH_SUBCOMMANDS.has(sub)) return deny([], { gitOp: sub });
    const hits = new Set();
    if (sub && GIT_PATHSPEC_SUBCOMMANDS.has(sub)) {
      for (const p of PROTECTED_LIB.protectedPathsNamedIn(text)) hits.add(p);
      const base = gitBaseDir(tokens, idx, projectDir);
      let afterDashDash = false;
      for (let i = idx + 1; i < tokens.length; i++) {
        const w = String(tokens[i]);
        if (!afterDashDash && w === "--") { afterDashDash = true; continue; }
        if (!afterDashDash && w.startsWith("-")) continue;
        for (const p of PROTECTED_LIB.pathspecProtectedPaths(w, projectDir, base)) hits.add(p);
      }
      if (hits.size) return deny([...hits], { gitOp: sub });
    } else {
      // Anchored per-sub-token fragment match over every word (verb and git subcommand included),
      // replacing the whole-text substring scan: a fragment after a leading directory no longer matches.
      for (const t of tokens) for (const s of subTokens(t)) for (const p of anchoredProtectedPaths(s)) hits.add(p);
      for (const p of argumentProtectedPaths(tokens, idx, projectDir)) hits.add(p);
    }
    return hits.size ? deny([...hits]) : null;
  } catch {
    return deny([], { libUnavailable: true });
  }
}

/**
 * Pure, no I/O. True when word names git: its basename, lower-cased, is "git" or "git.exe". Both
 * "/" and "\" count as separators, so /usr/bin/git, ./git, bin/git.exe, GIT and C:\tools\git.exe
 * are all caught. A word that only contains git (gitk, digit) is not matched.
 * @see backlog.fix.child-bash-git-unseen-environment-fail-closed
 */
function isGitWord(word) {
  const base = String(word).split(/[\\/]/).pop().toLowerCase();
  return base === "git" || base === "git.exe";
}

/**
 * Pure classifier — no I/O. Returns one of:
 *   { action: "allow", kind: "empty" }  an empty command (nothing runs)
 *   { action: "redirect", kind: "read" }  recognized read → Research Agent
 *   { action: "deny", kind: "metacharacter" }  shell chaining/obfuscation
 *   { action: "deny", kind: "git-write" }  git commit/add/rm/stage → Ship Governor path
 *   { action: "deny", kind: "git-exec" }  git that can reach a shell (config, alias, exec option)
 *   { action: "deny", kind: "protected-config", paths }  names protected rks config/state, git
 *     apply/am, a checkout/restore pathspec that can reach it, or an argument resolving to a
 *     protected path, directory or glob
 *   { action: "deny", kind: "git-history" }  git that changes history, refs or remotes
 *   { action: "deny", kind: "git-unseen-environment" }  every other git command (first word git,
 *     or a basename of git or git.exe in any case): it would run after the CLAUDE_ENV_FILE
 *     contents this hook is not given
 *   { action: "deny", kind: "unknown" }  everything else, build, test and package-manager
 *     commands included
 * No command is admitted by its first word. The second parameter (formerly the project
 * testCommand tokens) is ignored whatever a caller passes, so it admits nothing; it stays in the
 * signature so existing (command, undefined, projectDir) callers keep working.
 * @see backlog.fix.child-bash-git-unseen-environment-fail-closed
 */
export function classifyBashCommand(command, _ignoredExtraTokens, projectDir = PROJECT_DIR) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return { action: "allow", kind: "empty" };
  const scan = scanShellWords(trimmed);
  if (!scan.ok) return { action: "deny", kind: "metacharacter" };
  const tokens = scan.words;
  if (tokens.length === 0) return { action: "deny", kind: "metacharacter" };
  if (scan.quotedMeta && !quoteRelaxationApplies(tokens)) return { action: "deny", kind: "metacharacter" };
  const token = tokens[0];
  // First of the git checks, so a git write verb keeps its own kind.
  if (token === "git" && GIT_WRITE_SUBCOMMANDS.has(gitSubcommand(tokens))) {
    return { action: "deny", kind: "git-write" };
  }
  // After git-write (so a write verb keeps that kind). @see backlog.fix.child-bash-git-shell-exec-bypass
  if (token === "git" && gitCanReachShell(tokens)) {
    return { action: "deny", kind: "git-exec" };
  }
  // After git-write and git-exec (so those kinds hold) and before the read redirect. Skipped for
  // READ_COMMANDS verbs, which keep redirect/read. @see backlog.fix.child-bash-protected-rks-config-write-routes
  const protectedResult = protectedConfigCheck(tokens, trimmed, projectDir || PROJECT_DIR);
  if (protectedResult) return protectedResult;
  // After git-write, git-exec and protected-config (so those kinds hold).
  // @see backlog.fix.child-bash-git-history-remote-verbs-ungoverned
  if (token === "git" && gitChangesHistory(tokens)) {
    return { action: "deny", kind: "git-history" };
  }
  // After every other git check (so their more specific kinds hold) and before the read redirect:
  // every remaining git command is denied, because it would run after the CLAUDE_ENV_FILE contents
  // this hook is not given. @see backlog.fix.child-bash-git-unseen-environment-fail-closed
  if (isGitWord(token)) {
    return { action: "deny", kind: "git-unseen-environment" };
  }
  if (READ_COMMANDS.has(token)) return { action: "redirect", kind: "read" };
  // Nothing is admitted by its first word: build, test and package-manager commands, a project
  // testCommand and every other verb are denied.
  return { action: "deny", kind: "unknown" };
}

const PROTECTED_STORY_ROUTE = "To change a protected config file, file a story whose targetFiles lists its exact path and build it guardrails-off, or ask the user to edit the file directly.";

/**
 * Pure, no I/O. The reason for a protected-config denial: names the protected file(s) (split into
 * config and runtime-state classes), the governed route to change a config file, and, for git
 * apply/am or a checkout/restore pathspec, what to do instead. Never advises turning hooks off.
 * @see backlog.fix.child-bash-protected-rks-config-write-routes
 */
function protectedConfigReason(result) {
  const paths = Array.isArray(result && result.paths) ? result.paths.map(String) : [];
  const gitOp = result && result.gitOp;
  if (result && result.libUnavailable) {
    const what = gitOp ? `git ${gitOp}` : "this command, which names .rks, .routekit or .mcp.json,";
    return `Denied fail-closed: the hook could not load lib/protected-rks-paths.mjs, so it cannot verify that ${what} leaves protected rks configuration untouched. Until the hooks tree is repaired (re-sync the hooks), git apply, git am, git checkout, git restore and any non-read command naming .rks, .routekit or .mcp.json are refused. Read files through the Research Agent. ${PROTECTED_STORY_ROUTE}`;
  }
  if (gitOp === "apply" || gitOp === "am") {
    return `git ${gitOp} is denied in child Bash: a patch's target files cannot be verified from the command, so it could rewrite protected rks configuration (such as .rks/project.json). Make the change with a story built through the normal plan, or ask the user to apply the patch in their own terminal. ${PROTECTED_STORY_ROUTE}`;
  }
  const config = PROTECTED_LIB ? paths.filter((p) => PROTECTED_LIB.PROTECTED_CONFIG_PATHS.includes(p)) : paths;
  const state = PROTECTED_LIB ? paths.filter((p) => PROTECTED_LIB.PROTECTED_STATE_PATHS.includes(p)) : [];
  const parts = [`This command names protected rks file(s): ${paths.join(", ")}.`];
  parts.push("A command line cannot be proven read-only, so any non-read command naming a protected path is denied, even a read-only one. Read files through the Research Agent.");
  if (config.length) parts.push(`${config.join(", ")} configure what rks permits. ${PROTECTED_STORY_ROUTE}`);
  const notes = PROTECTED_LIB && PROTECTED_LIB.PROTECTED_STATE_NOTES && typeof PROTECTED_LIB.PROTECTED_STATE_NOTES === "object" ? PROTECTED_LIB.PROTECTED_STATE_NOTES : {};
  const hasNote = (p) => Object.prototype.hasOwnProperty.call(notes, p);
  const serverState = state.filter((p) => !hasNote(p));
  if (serverState.length) parts.push(`${serverState.join(", ")} ${serverState.length === 1 ? "is" : "are"} runtime state written only by the rks MCP server; no Bash command may write ${serverState.length === 1 ? "it" : "them"}.`);
  for (const p of state.filter(hasNote)) parts.push(`${p} is ${notes[p].what}, written only by ${notes[p].writers}; no Bash command may write it. ${notes[p].route}`);
  if (gitOp === "checkout" || gitOp === "restore") {
    parts.push("A pathspec of ., a protected directory, a glob or pathspec magic can reach protected files. No git checkout or git restore runs in child Bash in any form: to discard changes to other files, use rks_governor_init then rks_agent_git, or ask the user to run the command in their own terminal.");
  }
  return parts.join(" ");
}

/**
 * Pure deny-reason builder, no I/O. Takes a classifyBashCommand() result and returns the
 * user-facing reason. A metacharacter denial must not claim the verb is off the allowlist:
 * the scanShellWords metacharacter check runs before the leading verb is looked at. No reason
 * tells the caller to run a git, build, test or package-manager command in Bash. The second
 * parameter is ignored (no command is admitted by its first word, so there is no allowlist to
 * print); it stays so existing (result, allowlist) callers keep working.
 */
export function denyReasonFor(result, _ignoredAllowlist = ALLOWLIST) {
  const kind = result && result.kind;
  if (kind === "read") {
    return "File reads/searches must go through the Research Agent, not direct Bash — cat/grep/find bypass the read boundary.";
  }
  if (kind === "git-write") {
    return "git commit, add, rm and stage must not be run directly in Bash. Commits go through a Governor: the Ship Governor ad-hoc Path 3 (/ship) with `files` (the exact paths to commit) and `rawMessage` (the complete message, trailers included), which commits via rks_git_commit and pushes with no story token; or rks_governor_init then rks_agent_git.";
  }
  if (kind === "git-history") {
    return "git commands that change history, refs or remotes (push, pull, fetch, merge, rebase, reset, revert, cherry-pick, commit-tree, and the write forms of branch, tag, remote, stash, reflog, worktree, symbolic-ref, and the ref-creating forms of checkout and switch: -b/-c, --orphan, --track/-t, --guess, and a bare branch name, which git may turn into a new local branch from a remote one) are denied in child Bash, and no other git command runs in child Bash either. To switch to an existing local branch, use the governed route /ops: rks_governor_init with flowType ops, then rks_checkout, which switches only to an existing local branch. To discard changes to a file, use rks_governor_init then rks_agent_git, or ask the user to run the command in their own terminal. Use the governed route for the rest: push a feature branch and merge its PR through /ship; promote the working branch to integration through /ops (rks_promote), and staging to main through /release (rks_release); fetch/pull sync is part of /ship; reset, stash and branch write forms (creating a branch included) go through rks_governor_init then rks_agent_git. Anything else (rebase, revert, cherry-pick, commit-tree, tag, remote, reflog, worktree, symbolic-ref changes): ask the user to run it in their own terminal, or put it in a story plan as a run_command step executed by rks_exec.";
  }
  if (kind === "metacharacter") {
    return "This command contains an unquoted shell metacharacter (one of ; & | ` $ ( ) { } < > \\ or a newline), or quoting the hook cannot read unambiguously (an unbalanced quote; $, a backtick or a backslash escape inside double quotes; a newline inside quotes; or a quoted metacharacter on a verb other than a read command or a git command in which every global option before the subcommand is on the permitted list, such as -C, --git-dir or --no-pager). The child Bash hook denies such a command before its leading verb is considered. Drop redirection, pipes, chaining and substitution (for example remove `2>&1`, or split `a && b` into separate calls), or use one of the other options listed with this denial.";
  }
  if (kind === "protected-config") return protectedConfigReason(result);
  if (kind === "git-exec") {
    return "This git command was denied because it can run a shell command: config injection (-c, --config-env, git config), a global option before the subcommand that is not on the permitted list (such as --exec-path or --attr-source), an alias or any subcommand outside the child git subcommand allowlist, a command-taking option (rebase --exec/-x, --upload-pack, --receive-pack) or a file-writing option such as --output. No git command runs in child Bash in any form, because the hook cannot see the CLAUDE_ENV_FILE contents that run before it. Use a governed route: rks_governor_init then rks_git_state for branch and clean-tree state; the Research Agent for history and diffs; /ship for commits and pushes; rks_governor_init then rks_agent_git for other git work; or ask the user to run the command in their own terminal.";
  }
  if (kind === "git-unseen-environment") {
    return "git does not run directly in child Bash, in any form (read forms such as git status, git log, git diff and git show included). Claude Code runs the file named by CLAUDE_ENV_FILE as shell code before each Bash command and does not give that file to this hook, so the hook cannot verify the environment, git config or shell functions git would run with, and git can start other programs from them (a pager, a diff driver, a filter or fsmonitor). Use a governed route instead: for branch and clean-tree state, rks_governor_init then rks_git_state; for history, diffs and file contents, the Research Agent (rks_agent_research); for commits and pushes, /ship; to switch to an existing local branch, /ops (rks_governor_init with flowType ops, then rks_checkout); for other git work, rks_governor_init then rks_agent_git. git run by a Governor runs inside the rks MCP server process, not in Bash. Otherwise ask the user to run the command in their own terminal.";
  }
  return "This command is denied in child Bash: no command is admitted here by its first word. Build, test and package-manager commands (node, npm, npx, pnpm, yarn, tsc, vitest, eslint, prettier and the project's testCommand) do not run directly either: each can run arbitrary project code, and each would run after the CLAUDE_ENV_FILE contents this hook is not given. Tests run through rks_exec from the story's testFiles, using the project's testCommand (or the detected runner); builds, installs and scripts go in a story plan as run_command steps executed by rks_exec, subject to the run_command command policy. Otherwise ask the user to run the command in their own terminal.";
}

/**
 * Pure, no I/O. The options a caller actually has after a NON-READ denial (metacharacter,
 * protected-config, git-exec, git-unseen-environment or unknown verb). For a git kind a Governor can
 * run git (rks_git_state, rks_agent_git) inside the rks MCP server process rather than in Bash; for
 * every other kind no agent can run the command: rks has no ad-hoc execution agent and the Research
 * Agent is read-only. No line tells the caller to run a command in Bash. The second parameter is
 * ignored and stays for existing callers.
 */
export function denyOptionsFor(result, _ignoredAllowlist = ALLOWLIST) {
  const kind = result && result.kind;
  const gitKind = kind === "git-exec" || kind === "git-unseen-environment";
  const first = kind === "metacharacter"
    ? "1. Drop the unquoted metacharacter or split the command: remove redirection such as `2>&1`, and run chained commands such as `a && b` as separate calls. Metacharacters inside balanced quotes are read as literal text only for read commands and for a git command in which every global option before the subcommand is on the permitted list, such as -C, --git-dir or --no-pager; inside double quotes, $, backticks and backslash escapes are still refused."
    : kind === "protected-config"
    ? `1. Do not change protected rks files from Bash. To read one, launch the Research Agent. ${PROTECTED_STORY_ROUTE} git checkout and git restore do not run in child Bash in any form: to discard changes to other files, use rks_governor_init then rks_agent_git.`
    : gitKind
    ? "1. git does not run directly in child Bash, in any form. Use a governed route: rks_governor_init then rks_git_state for branch and clean-tree state; the Research Agent for history, diffs and file contents; /ship for commits and pushes; /ops (rks_checkout) to switch to an existing local branch; rks_governor_init then rks_agent_git for other git work."
    : "1. Build, test and package-manager commands do not run directly in child Bash. Tests run through rks_exec from the story's testFiles, using the project's testCommand (or the detected runner).";
  return [
    gitKind
      ? "This command was not run. A Governor can run git for you: git run through rks_git_state or rks_agent_git runs inside the rks MCP server process, not in Bash."
      : "This command was not run, and no agent can run it for you: rks has no ad-hoc execution agent, and the Research Agent is read-only.",
    first,
    "2. If the command is part of implementing a story, put it in the story plan as a run_command step and execute the plan with rks_exec.",
    "3. Otherwise, ask the user to run it in their terminal and paste the output.",
  ];
}

/**
 * Pure, no I/O. The keyless-mode deny envelope for a git-write denial. With no LLM credential no
 * Governor can run, so there is no REDIRECT ORDER: the user runs the git command themselves.
 */
export function gitWriteKeylessDenyOutput(result) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: denyReasonFor(result),
      additionalContext: [
        "This command was not run.",
        "Keyless mode (no LLM credential): Governors are unavailable, and with them rks_agent_git and the Ship Governor (rks_git_commit).",
        "Ask the user to run this git command in their own terminal.",
        "To delete a tracked file, ask the user to run `git rm <path>` in their own terminal (it only stages the deletion); in keyless mode the commit also runs in their terminal, and with a credential it goes through the Ship Governor ad-hoc Path 3 with that path in `files`.",
      ].join("\n"),
    },
  };
}

/**
 * Pure, no I/O. The keyless-mode deny envelope for a git-history denial. With no LLM credential no
 * Governor can run, so there is no REDIRECT ORDER: the user runs the git command themselves.
 * @see backlog.fix.child-bash-git-history-remote-verbs-ungoverned
 */
export function gitHistoryKeylessDenyOutput(result) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: denyReasonFor(result),
      additionalContext: [
        "This command was not run.",
        "Keyless mode (no LLM credential): Governors are unavailable, and with them /ship, /ops, /release and rks_agent_git.",
        "Ask the user to run this git command in their own terminal.",
      ].join("\n"),
    },
  };
}

/**
 * Pure, no I/O. The keyless-mode deny envelope for a git-unseen-environment denial. With no LLM
 * credential no Governor can run, so there is no REDIRECT ORDER: the user runs the git command
 * themselves. @see backlog.fix.child-bash-git-unseen-environment-fail-closed
 */
export function gitUnseenEnvironmentKeylessDenyOutput(result) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: denyReasonFor(result),
      additionalContext: [
        "This command was not run.",
        "Keyless mode (no LLM credential): Governors are unavailable, and with them rks_git_state, rks_agent_git, /ship and /ops.",
        "Ask the user to run this git command in their own terminal and paste the output.",
      ].join("\n"),
    },
  };
}

/**
 * Pure, no I/O. The PreToolUse deny envelope for a NON-READ denial: same shape as
 * buildRedirectOutput's, with no REDIRECT ORDER and no GOVERNOR ROUTING.
 */
export function nonReadDenyOutput(result, allowlist = ALLOWLIST) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: denyReasonFor(result, allowlist),
      additionalContext: denyOptionsFor(result, allowlist).join("\n"),
    },
  };
}

async function main() {
  const hookData = await readHookInput();
  if (!hookData || typeof hookData !== "object" || Array.isArray(hookData)) denyOnRuntimeError();
  if (hookData.tool_name !== "Bash") process.exit(0);
  if (isGuardrailsOff()) process.exit(0);

  const command = (hookData.tool_input || {}).command || "";
  // backlog.fix.hook-secret-redaction-at-source: every command-derived string this hook logs, sends to
  // events or shows the model is the FULL command with its secret words masked, and only then cut.
  // maskSecretWords never throws; a redactor failure yields [REDACTED]. A command with no secret word
  // is unchanged, so every emitted string stays byte-identical to before.
  const shownCommand = maskSecretWords(String(command));
  // No project testCommand is read: nothing is admitted by its first word, so a declared
  // testCommand widens nothing. @see backlog.fix.child-bash-git-unseen-environment-fail-closed
  const result = classifyBashCommand(command);
  if (result.action === "allow") process.exit(0);

  // Research-Agent outage fallthrough (fail-closed) — read-class Bash ONLY, and only for a command
  // with no metacharacter anywhere, quoted or unquoted. A command with an unquoted metacharacter, or
  // an unknown verb, returns action:"deny" and never reaches here. A read verb whose only
  // metacharacters are quoted classifies redirect/read under the quote relaxation, but its quoted
  // payload can still execute (awk system(), find -exec sh -c), so it takes the normal Research
  // Agent redirect below instead of running. A fresh infra breadcrumb lets ONLY an explicit
  // allowlist run directly for diagnosis (isOutageSafeReadCommand over the dequoted words):
  // cat/grep/find/head/tail/ls, exact verb, with find's write/exec primaries (-exec, -execdir, -ok,
  // -okdir, -delete, -fprint*, -fls) denied. Every other read verb (sed, awk, sort, rg, fd, …) and
  // any denied find primary takes the normal Research Agent redirect below.
  // @see backlog.fix.bash-metachar-check-quote-aware
  // @see backlog.fix.outage-fallthrough-bash-verb-allowlist
  if (result.action === "redirect" && result.kind === "read") {
    const outageScan = scanShellWords(String(command).trim());
    const outage = outageScan.ok && !outageScan.quotedMeta && isOutageSafeReadCommand(outageScan.words)
      && !outageWordsReachSecret(outageScan.words)
      ? isResearchAgentOutage(PROJECT_DIR)
      : false;
    if (outage) {
      emitOutageFallthrough({ blockedTool: "Bash", targetPath: shownCommand.trim().slice(0, 160), category: outage.category, projectDir: PROJECT_DIR });
      process.exit(0);
    }
  }

  const projectId = getProjectId();
  const isRead = result.kind === "read";
  const reason = denyReasonFor(result);
  const query = `inspect/search: ${shownCommand.trim().slice(0, 160)}`;

  appendTelemetry({
    ts: new Date().toISOString(),
    hook: "redirect-read-bash-to-agent",
    blocked: true,
    reason,
    command: shownCommand.slice(0, 200),
    projectId,
    kind: result.kind,
  });

  // git write verbs (commit/add/rm/stage) route to a Governor. Branches BEFORE the non-read block
  // below, whose text says no agent can run the command (false for git-write).
  if (result.kind === "git-write") {
    if (isKeyless()) {
      // Nothing is routed in keyless mode, so the bump carries no redirectAgent.
      emitGuardrailBump({ reason, blockedTool: "Bash", projectId });
      denyWithRedirect(gitWriteKeylessDenyOutput(result));
    }
    // buildRedirectOutput emits the guardrail bump (redirectAgent rks_agent_git); do not emit twice.
    const sub = gitSubcommand(scanShellWords(String(command).trim()).words);
    denyWithRedirect(buildRedirectOutput({
      reason,
      agent: "mcp__rks__rks_agent_git",
      agentParams: { projectId, request: `git ${sub} (blocked in Bash): ${shownCommand.trim().slice(0, 160)}` },
      instructions: [
        "The raw git command was not run. Do not retry it in Bash, and do not call rks_git_commit yourself (an untokened call is refused).",
        "To commit: launch the Ship Governor (/ship) ad-hoc Path 3 with `files` (the exact paths) and `rawMessage` (the complete message, trailers included); it commits via rks_git_commit and pushes with no story token. Or: rks_governor_init then rks_agent_git.",
        "To delete a tracked file, ask the user to run `git rm <path>` in their own terminal (it only stages the deletion), then commit through the Ship Governor ad-hoc Path 3 with that path in `files`.",
      ],
      project: projectId,
    }));
  }

  // git commands that change history, refs or remotes route to a governed path. Branches BEFORE the
  // non-read block below, whose text says no agent can run the command (false for git-history).
  // @see backlog.fix.child-bash-git-history-remote-verbs-ungoverned
  if (result.kind === "git-history") {
    if (isKeyless()) {
      emitGuardrailBump({ reason, blockedTool: "Bash", projectId });
      denyWithRedirect(gitHistoryKeylessDenyOutput(result));
    }
    const sub = gitSubcommand(scanShellWords(String(command).trim()).words);
    denyWithRedirect(buildRedirectOutput({
      reason,
      agent: "mcp__rks__rks_agent_git",
      agentParams: { projectId, request: `git ${sub} (blocked in Bash): ${shownCommand.trim().slice(0, 160)}` },
      instructions: [
        "The raw git command was not run. Do not retry it in Bash.",
        "Push of a feature branch and merge of its PR: /ship. Promotion of the working branch to integration: /ops (rks_promote); staging to main: /release (rks_release). Both prompt for permission.",
        "reset, stash, branch and checkout write forms: rks_governor_init then rks_agent_git.",
        "Anything else (rebase, revert, cherry-pick, commit-tree, tag, remote, reflog, worktree, symbolic-ref changes): ask the user to run it in their own terminal, or put it in a story plan as a run_command step executed by rks_exec.",
      ],
      project: projectId,
    }));
  }

  // Every other git command (git-unseen-environment) routes to a governed path: git run by a Governor
  // runs inside the rks MCP server process, which this Bash call's CLAUDE_ENV_FILE does not reach.
  // Branches BEFORE the non-read block below, whose text says no agent can run the command (false here).
  // @see backlog.fix.child-bash-git-unseen-environment-fail-closed
  if (result.kind === "git-unseen-environment") {
    if (isKeyless()) {
      emitGuardrailBump({ reason, blockedTool: "Bash", projectId });
      denyWithRedirect(gitUnseenEnvironmentKeylessDenyOutput(result));
    }
    // buildRedirectOutput emits the guardrail bump (redirectAgent rks_agent_git); do not emit twice.
    const sub = gitSubcommand(scanShellWords(String(command).trim()).words);
    denyWithRedirect(buildRedirectOutput({
      reason,
      agent: "mcp__rks__rks_agent_git",
      agentParams: { projectId, request: `${sub ? `git ${sub}` : "git"} (blocked in Bash): ${shownCommand.trim().slice(0, 160)}` },
      instructions: [
        "The raw git command was not run. Do not retry it in Bash, in any form.",
        "Branch and clean-tree state: rks_governor_init, then rks_git_state.",
        "History, diffs and file contents: launch the Research Agent (rks_agent_research).",
        "Commits and pushes: /ship. Switching to an existing local branch: /ops (rks_checkout).",
        "Other git work: rks_governor_init then rks_agent_git, or ask the user to run the command in their own terminal.",
      ],
      project: projectId,
    }));
  }

  // Non-read denials (metacharacter, protected-config, git-exec, unknown verb) are NOT routed to an
  // agent. The Research Agent is read-only and rks has no ad-hoc execution agent, so a redirect could not act.
  if (!isRead) {
    emitGuardrailBump({ reason, blockedTool: "Bash", projectId });
    denyWithRedirect(nonReadDenyOutput(result));
  }

  // Keyless mode is MESSAGING-ONLY here (INV-2): the deny/redirect DECISION is unchanged — raw
  // reads stay governed — but with no LLM credential the Research Agent is unavailable, so point
  // the user at the keyless retrieval primitive (rks_rag_query) instead.
  const instructions = isKeyless() && isRead
    ? [
        "Keyless mode (no LLM credential): the Research Agent is unavailable.",
        "Subscription route: on a machine with a Claude subscription, set RKS_SUBSCRIPTION_CREDENTIAL=1 (environment or project .env), run `claude /login` with your claude.ai account (Claude Code CLI 2.1.293 or later), and set the research agent to backend: claude-cli in .rks/agents.yaml. Starting any Governor (rks_governor_init) re-probes and restores the subscription state; with no Governor activity, hook posture falls back to keyless once the probe status file passes its TTL.",
        "Use rks_rag_query for keyless semantic retrieval over the knowledge base instead of a raw file read/search.",
      ]
    : [
        "Read/search: launch the Research Agent (Verify pattern in CLAUDE.md) with what you need.",
      ];

  denyWithRedirect(buildRedirectOutput({
    reason,
    agent: "mcp__rks__rks_agent_research",
    agentParams: { projectId, query },
    instructions,
    project: projectId,
  }));
}

// Only run when executed directly as a hook — importing for classifyBashCommand
// (tests) must not trigger stdin reading.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write("\nredirect-read-bash-to-agent: tool call denied fail-closed because the hook hit a runtime error.\n\n");
  process.exit(2);
}

if (isMain) {
  main().catch(() => denyOnRuntimeError());
}
