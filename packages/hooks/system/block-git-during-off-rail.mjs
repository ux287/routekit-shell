#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Route direct git write operations to guardrails-on during off-rail sessions.
 *
 * When guardrails are off (hooks.bak/ exists), agents should not run raw git
 * write commands (add, commit, push, stash, merge, rebase, reset, restore,
 * cherry-pick, revert, tag, rm, apply, am). Instead, treat the gesture as a completion
 * signal and route to rks_guardrails_on, which handles commit → branch → PR →
 * merge → cycle_complete automatically.
 *
 * Every other off-rail Bash/Shell command is denied (backlog.fix.offrail-bash-deny-undeclared-commands).
 * The hook is given the command text, not the shell setup the host may run before it: under Claude
 * Code the CLAUDE_ENV_FILE contents run as shell code before every Bash command and a PreToolUse
 * hook is not given that file, and for a Cursor Shell command the hook reads no such setup either.
 * So no command, git reads included, can be shown to run no program. There is no allow list. Tests, sync-hooks and the story's declared commands run
 * through rks_offrail_run; files are read with the Read tool, git state with rks_git_state and
 * rks_offrail_git_read. With .routekit/hooks.bak present and no valid .rks/active-scope.json the
 * deny is offrail_bash_no_session and routes to restoring the hooks or opening a real off-rail
 * session (backlog.fix.offrail-bash-deny-no-session-route).
 *
 * Protected rks files (backlog.fix.child-bash-protected-rks-config-write-routes): off-rail this is
 * the only Bash gate (the read tier is relocated), so after the ship/discard routing every off-rail
 * Bash command — git or not, with or without shell operators — that names a protected rks path
 * (lib/protected-rks-paths.mjs), or a git checkout/restore whose pathspec can reach one, is denied.
 * A config-class path is exempt only when the session's .rks/active-scope.json is writeMode
 * "scoped" and allowedFiles holds that EXACT path; state-class paths are never exempt; a missing or
 * corrupt scope file exempts nothing.
 *
 * Fail-closed load: every static import is a Node builtin. ./hook-output.mjs and
 * ../lib/protected-rks-paths.mjs are loaded by guarded dynamic import. Off-rail, if either fails to
 * load, every command is still denied by builtin-only code (exit 0 with a deny). Fail-closed error
 * paths write fixed text only: a stage word and the error's constructor name, never an error
 * message or payload text. On-rail (no hooks.bak) the hook always exits 0 with no output, whatever
 * loaded.
 *
 * Tier: system (never disabled by rks_guardrails_off)
 */
import fs from "node:fs";
import path from "node:path";

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const HOOKS_BAK = path.join(PROJECT_DIR, ".routekit", "hooks.bak");

/**
 * Check if an off-rail session is active.
 * The presence of hooks.bak/ means rks_guardrails_off moved hooks there.
 */
function isOffRailActive() {
  // Inactive only when hooks.bak is positively absent (lstat ENOENT, offRailPositivelyInactive below):
  // existsSync follows symlinks and reads a self-referential or dangling one as absent, so a path
  // whose absence cannot be established counts as off-rail active.
  return !offRailPositivelyInactive();
}

/**
 * Extract git subcommands from a bash command string.
 * Handles chained commands (&&, ;, |).
 */
function extractGitSubcommands(command) {
  const gitCmdRegex = /\bgit\s+([a-z-]+)/gi;
  const matches = [];
  let m;
  while ((m = gitCmdRegex.exec(command)) !== null) {
    matches.push(m[1].toLowerCase());
  }
  return matches;
}

/**
 * Git subcommands that mutate the repository or working tree.
 * apply and am write the files a patch names, which the command line does not show.
 */
const WRITE_SUBCOMMANDS = new Set([
  "add",
  "commit",
  "push",
  "stash",
  "merge",
  "rebase",
  "reset",
  "restore",
  "clean",
  "cherry-pick",
  "revert",
  "tag",
  "rm",
  "apply",
  "am",
]);

/**
 * git tag classification (backlog.fix.off-rail-git-tag-listing-misread-as-creation).
 * "tag" stays in WRITE_SUBCOMMANDS so the fail-closed branch in main() keeps denying every
 * git tag form. In routeGitWrite only, a git tag invocation is classified from its arguments:
 *   READ-ONLY — no arguments; list mode (-l / --list, with optional patterns, or implied by
 *     --contains / --no-contains / --points-at / --merged / --no-merged, each with an optional
 *     commit, and by -n / -n<num>); verify mode (-v / --verify <name>...); plus the neutral
 *     options --sort, --format, --color, --column, -i / --ignore-case.
 *   MUTATING — a positional tag name outside list/verify mode (git tag v1, git tag v1 <commit>),
 *     or any of -a, -s, -u, -f, -d, -m, -F, -e, --annotate, --sign, --local-user, --force,
 *     --delete, --message, --file, --edit, --create-reflog, --cleanup, --trailer.
 * Anything the classifier does not recognise (an unknown or combined flag), or any error, is
 * MUTATING, which keeps the existing rks_guardrails_on redirect.
 */
const TAG_LIST_IMPLYING_OPTS = new Set([
  "--contains", "--no-contains", "--points-at", "--merged", "--no-merged",
]);
const TAG_NEUTRAL_OPTS_WITH_VALUE = new Set(["--sort", "--format"]);
const TAG_NEUTRAL_FLAGS = new Set(["--color", "--column", "--no-column", "-i", "--ignore-case", "--omit-empty"]);

/** True only when this git tag invocation provably reads (lists / verifies) and writes nothing. */
function isReadOnlyTagInvocation(inv) {
  const args = inv.words.slice(inv.idx + 1);
  let listMode = false;
  let verifyMode = false;
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === "--") { positional += args.length - i - 1; break; }
    if (!w.startsWith("-") || w === "-") { positional++; continue; }
    const name = w.startsWith("--") ? w.split("=")[0] : w;
    if (w === "-l" || w === "--list") { listMode = true; continue; }
    if (w === "-v" || w === "--verify") { verifyMode = true; continue; }
    if (/^-n\d*$/.test(w)) { listMode = true; continue; }
    if (TAG_LIST_IMPLYING_OPTS.has(name)) {
      listMode = true;
      // optional next-word commit
      if (!w.includes("=") && i + 1 < args.length && !args[i + 1].startsWith("-")) i++;
      continue;
    }
    if (TAG_NEUTRAL_OPTS_WITH_VALUE.has(name)) {
      if (!w.includes("=")) i++;
      continue;
    }
    if (TAG_NEUTRAL_FLAGS.has(name)) continue;
    return false; // mutating or unrecognised flag
  }
  return positional === 0 || listMode || verifyMode;
}

/**
 * Drop "tag" from writeOps only when every git tag invocation is read-only AND the number of
 * tag invocations found per segment equals the number of "tag" entries extracted. Any doubt or
 * error keeps "tag" (mutating), because routeGitWrite runs outside any try and a throw would
 * reach main().catch, which denies fail-closed (exit 2) unless off-rail is positively inactive.
 */
function dropReadOnlyTag(writeOps, command) {
  const tagCount = writeOps.filter((op) => op === "tag").length;
  if (tagCount === 0) return writeOps;
  try {
    const tagInvs = gitInvocations(command).filter((inv) => inv.sub === "tag");
    if (tagInvs.length !== tagCount) return writeOps;
    if (!tagInvs.every(isReadOnlyTagInvocation)) return writeOps;
    return writeOps.filter((op) => op !== "tag");
  } catch {
    return writeOps;
  }
}

/**
 * DISCARD gestures — the user is trying to THROW AWAY the off-rail work, not ship it.
 * These route to rks_guardrails_abort (discard + restore hooks, no commit/push) instead of
 * rks_guardrails_on (which always commits/ships). Destructive `git checkout -- <path>` is
 * added to this set in main(). (Without this split, a `git reset` to bail out gets hijacked
 * into a ship — the exact trap that made backing out off-rail work so painful.)
 */
const DISCARD_SUBCOMMANDS = new Set([
  "reset",
  "restore",
  "stash",
  "clean",
]);

/**
 * Check if the full command contains dangerous checkout patterns.
 * We allow `git checkout <branch>` for navigation but block `git checkout -- .`
 * which discards changes.
 */
function isDestructiveCheckout(command) {
  return /\bgit\s+checkout\s+--\s/i.test(command);
}

// git global options that take their value as the next word.
const GIT_OPTS_WITH_VALUE = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path",
]);
// git subcommands whose pathspecs can overwrite working-tree files.
const PATHSPEC_SUBCOMMANDS = new Set(["checkout", "restore"]);

/**
 * Pure, builtin-only, never throws. Splits a command into word lists at shell operators
 * (; & | newline parentheses redirections backtick), dequoting single and double quotes.
 * Lexical only: used to find git checkout/restore pathspecs, never to allow anything.
 */
function shellSegments(command) {
  const segs = [[]];
  try {
    let cur = null;
    let quote = null;
    const flush = () => { if (cur !== null) { segs[segs.length - 1].push(cur); cur = null; } };
    const text = String(command);
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) quote = null;
        else cur += ch;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; if (cur === null) cur = ""; continue; }
      if (ch === "\\" && i + 1 < text.length) { cur = (cur ?? "") + text[++i]; continue; }
      if (ch === " " || ch === "\t") { flush(); continue; }
      if (";&|\n\r()<>`".includes(ch)) {
        flush();
        if (segs[segs.length - 1].length) segs.push([]);
        continue;
      }
      cur = (cur ?? "") + ch;
    }
    flush();
  } catch {
    // return what was read
  }
  return segs.filter((s) => s.length);
}

/**
 * Pure, never throws. For each git invocation in the command: { sub, idx, base, words }, where
 * base is the directory pathspecs resolve against (PROJECT_DIR moved by -C options).
 */
function gitInvocations(command) {
  const out = [];
  for (const words of shellSegments(command)) {
    const g = words.findIndex((w) => path.basename(w) === "git");
    if (g === -1) continue;
    let base = path.resolve(PROJECT_DIR);
    let idx = -1;
    for (let i = g + 1; i < words.length; i++) {
      const t = words[i];
      if (t === "-C") { base = path.resolve(base, words[i + 1] ?? ""); i++; continue; }
      if (t.startsWith("-C")) { base = path.resolve(base, t.slice(2)); continue; }
      if (t.startsWith("-")) { if (GIT_OPTS_WITH_VALUE.has(t)) i++; continue; }
      idx = i;
      break;
    }
    if (idx !== -1) out.push({ sub: words[idx].toLowerCase(), idx, base, words });
  }
  return out;
}

/** Builtin-only PreToolUse deny; exits 0. No telemetry write (lib/redact.mjs may be absent). */
function writeDeny(reason, additionalContext) {
  const hookSpecificOutput = {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  };
  if (additionalContext) hookSpecificOutput.additionalContext = additionalContext;
  process.stdout.write(JSON.stringify({ hookSpecificOutput }));
  process.exit(0);
}

async function readStdinJson() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return JSON.parse(input);
}

/**
 * True when p occurs in the raw text in full, in exact case, and not inside a longer path name: the
 * character before it is not a letter, digit, ., _, -, / or \, and the character after it is not a
 * letter, digit, ., _, -, / or \. Backslashes are not read as /: a backslash-written form is not the
 * path the shell hands the command. An occurrence preceded by / or \ is the tail of a longer path
 * (./.rks/project.json, /tmp/.rks/project.json) and does not count. An allowedFiles entry exempts a
 * config path only when this holds for the whole command and for every word that reaches the path.
 */
function writtenInFullExactCase(text, p) {
  const raw = String(text);
  const bound = /[A-Za-z0-9._\-/\\]/;
  let at = raw.indexOf(p);
  while (at !== -1) {
    const before = at === 0 ? "" : raw[at - 1];
    const after = raw[at + p.length] ?? "";
    if (!bound.test(before) && !bound.test(after)) return true;
    at = raw.indexOf(p, at + 1);
  }
  return false;
}

/**
 * The first delimiter that joins an exact-case occurrence of p in text to other text, or null: an
 * occurrence immediately preceded by ':' or ',' or immediately followed by '=', ':' or ','. Every
 * occurrence counts, bounded or not, so a joined occurrence anywhere in text is found. A single
 * preceding '=' (an option value such as --file=<p>) is not a join.
 * @see backlog.fix.off-rail-exemption-joined-delimiter-deny
 */
function joinedDelimiter(text, p) {
  const raw = String(text);
  let at = raw.indexOf(p);
  while (at !== -1) {
    const before = at === 0 ? "" : raw[at - 1];
    const after = raw[at + p.length] ?? "";
    if (before === ":" || before === ",") return before;
    if (after === "=" || after === ":" || after === ",") return after;
    at = raw.indexOf(p, at + 1);
  }
  return null;
}

/** True when every case-insensitive occurrence of each form of p in text is written exactly as p. */
function namedInExactCase(text, p) {
  const folded = String(text).replace(/\\/g, "/");
  const lower = folded.toLowerCase();
  const forms = [p, path.posix.basename(p), p.split("/")[0]];
  for (const form of forms) {
    const lf = form.toLowerCase();
    let at = lower.indexOf(lf);
    while (at !== -1) {
      if (folded.slice(at, at + form.length) !== form) return false;
      at = lower.indexOf(lf, at + 1);
    }
  }
  return true;
}

const CD_COMMANDS = new Set(["cd", "pushd"]);
// Long options that set the directory a command works in (tar, make, git, npm, pnpm, yarn and
// others). Followed like a cd. --chdir is not here: any chdir in the text is not followed.
const CHDIR_LONG_OPTIONS = new Set(["--directory", "--cwd", "--prefix", "--work-tree", "--dir"]);
// Every directory option name, --chdir included. getopt_long takes any unambiguous prefix of a long
// option, so a long option that is a prefix of one of these names may be that option.
const CHDIR_OPTION_NAMES = [...CHDIR_LONG_OPTIONS, "--chdir"];
const isChdirLongOption = (name) => /^--[A-Za-z]/.test(name) && CHDIR_OPTION_NAMES.some((o) => o.startsWith(name));
// Directories no cd, pushd or directory option may enter off-rail, so that a directory kept from one
// Bash call to the next never lies inside them.
const PROTECTED_DIR_ROOTS = [".rks", ".routekit"];
// Shell reserved words and builtins that may stand before the command word.
const COMMAND_PREFIX_WORDS = new Set(["builtin", "command", "exec", "time", "!", "{", "if", "then", "else", "elif", "do", "while", "until"]);
const MAX_CD_BASES = 64;
const MAX_SHELL_STRING_DEPTH = 4;
// A word holding whitespace or a shell operator may be a shell string run by bash -c, sh -c or eval.
const SHELL_STRING_CHARS = /[\s;&|()<>`]/;
// Parameter or command substitution in a word.
const SUBSTITUTION_CHARS = /[$`]/;

// The hook input cwd, absolute, set by main() before any check that reads it.
let inputCwd = null;

/** A change of directory this hook cannot follow. main() reports its cause, not a list of paths (R4/R9). */
function cdNotFollowed(cause) {
  return Object.assign(new Error(cause), { cdNotFollowed: true });
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Throws cdNotFollowed when the text names a change of directory the hook does not follow. */
function textNotFollowed(text) {
  // zsh ignores case and underscores in option names (setopt AUTO_C_D sets autocd), so underscores
  // are dropped before the tests.
  const t = String(text).replace(/_/g, "");
  if (/cdpath/i.test(t)) throw cdNotFollowed("the command names CDPATH, which changes where a cd or pushd lands");
  if (/chdir/i.test(t)) throw cdNotFollowed("the command holds chdir (env --chdir or an interpreter's chdir call), which the hook does not follow");
  if (/autocd/i.test(t)) throw cdNotFollowed("the command names the shell's autocd option, under which a bare directory name enters that directory");
  if (/cdablevars/i.test(t)) throw cdNotFollowed("the command names the shell's cdablevars option, under which cd NAME enters the directory held in the parameter NAME");
}

// An unquoted ( opens a subshell when the last character before it, spaces and tabs skipped, is one of
// these, or when there is none. A ( right after an unquoted $ opens a $( or $(( substitution.
const PAREN_OPENERS = ";&|(\n\r";
// Characters that may follow an unquoted ) that closes a subshell or a substitution.
const PAREN_CLOSE_FOLLOWERS = " \t;&|)<>\n\r";

/**
 * Returns a cause when the text holds a ( or ) that may be part of a glob group, or null. Under zsh,
 * (...) inside or after a word is a glob group (.r(k)s matches .rks), and bash with extglob reads
 * @(...), !(...), +(...), *(...) and ?(...) the same way, while shellSegments splits at ( and ), so
 * the walk would take .r as the word. Outside quotes and backslash escapes:
 *   - a ( passes only when it directly follows an unquoted $, or when the last character before it,
 *     spaces and tabs skipped, is ;, &, |, (, a newline or the start of the text (a subshell, as in
 *     (cd src && ls));
 *   - a ) passes only when it ends the text or is followed by a space, a tab, ;, &, |, ), <, > or a
 *     newline.
 * Quoting follows shellSegments: nothing inside '...' or "..." counts, a backslash outside quotes
 * makes the next character literal, and a quoted or escaped character counts as part of a word.
 * nested is true for a quoted string the walk re-reads as a possible bash -c, sh -c or eval string.
 * Over-approximating: a function definition f(), a case pattern written (a), a process substitution
 * <(...), a subshell after a reserved word (if (cd x)) and $(...) followed by more of the same word
 * are also reported. Builtin-only, never throws.
 */
function parenGlobCause(text, nested = false) {
  const t = String(text);
  const where = nested
    ? "a quoted string in the command, which the hook reads as a possible bash -c, sh -c or eval string, holds a"
    : "the command holds an unquoted";
  const glob = "under zsh, and bash with extglob, a parenthesis inside or after a word is a glob group (.r(k)s matches .rks), so the hook cannot tell which path or directory the word names";
  let quote = null;
  // The last character read, spaces and tabs skipped; "w" stands for a quoted or escaped character.
  let prev = "";
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quote) {
      if (ch === quote) quote = null;
      prev = "w";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      prev = "w";
      continue;
    }
    if (ch === "\\" && i + 1 < t.length) {
      i++;
      prev = "w";
      continue;
    }
    if (ch === " " || ch === "\t") continue;
    const near = () => JSON.stringify(t.slice(Math.max(0, i - 12), i + 13));
    if (ch === "(" && prev !== "" && !PAREN_OPENERS.includes(prev) && !(prev === "$" && t[i - 1] === "$")) {
      return `${where} ( that does not open a subshell or a $( substitution (near ${near()}); ${glob}`;
    }
    if (ch === ")" && i + 1 < t.length && !PAREN_CLOSE_FOLLOWERS.includes(t[i + 1])) {
      return `${where} ) followed by ${JSON.stringify(t[i + 1])} (near ${near()}); ${glob}`;
    }
    prev = ch;
  }
  return null;
}

/**
 * Walks a command for the protected-path check (backlog.fix.protect-rks-state-and-mcp-json-every-posture).
 * Lexical and over-approximating.
 *   - Bases: the project root, the hook input cwd (inputCwd) and the real path of each. Every word,
 *     and each part of it split on =, : and ",", is resolved under each base (path.resolve folds
 *     //, ./ and ..) and checked as a project-root-relative path with lib.protectedPathsNamedIn.
 *   - A cd or pushd word, a -C option (also -C<dir> and a short-option cluster ending in C, as in
 *     env -C, git -C, tar -C and make -C) and a CHDIR_LONG_OPTIONS option add the directory they
 *     name, resolved against every base already seen. Subshells, conditionals and popd are not
 *     modelled: a directory once entered stays a base for the rest of the command. A directory
 *     entered inside .rks or .routekit (lexically or through its real path) is recorded in entered.
 *   - A word holding whitespace or a shell operator (a bash -c, sh -c or eval string, or any other
 *     quoted text) is split again with shellSegments and its words are checked the same way.
 * Returns { hits, entered, followed }. Throws cdNotFollowed when a change of directory cannot be
 * followed: a target that is not a literal path (missing, -, +N/-N, or holding $, ~, a backtick, a
 * glob character or {); a cd or pushd inside a quoted shell string; a cd or pushd target that is
 * relative without a ./ or ../ prefix while CDPATH is set in the hook's environment; CDPATH, chdir
 * or autocd in the text; a command word built by substitution; source or . as the command; eval of
 * substituted text; strings nested deeper than MAX_SHELL_STRING_DEPTH; or more than MAX_CD_BASES
 * bases. It also throws cdNotFollowed when it does not fully understand the shape of a change of
 * directory: a cd or pushd option other than -L, -P, -e, -@ and -- (zsh -q, -s), more than one cd
 * or pushd operand (zsh cd OLD NEW), a short-option cluster holding C with text after it (-xCdir),
 * a long option that may abbreviate a directory option (--dire), or a -C or directory-option target
 * that begins with -. cdablevars, and option names spelled with underscores (AUTO_C_D), are not
 * followed either. A ( or ) that may be part of a glob group (parenGlobCause), in the command or in a
 * quoted shell string the walk re-reads, throws cdNotFollowed marked parenGlob, whether or not the
 * command changes directory. Builtin-only.
 */
function walkCommand(command, lib) {
  const root = path.resolve(PROJECT_DIR);
  const roots = [root];
  const realRoot = realpathOrNull(root);
  if (realRoot && realRoot !== root) roots.push(realRoot);
  const bases = [];
  const hits = new Set();
  // For each protected path hit, every word that reached it (the whole word passed to check, across
  // every base and every nested shell string the walk re-reads).
  const reachedBy = new Map();
  const reachedParts = new Map();
  const entered = new Set();
  let followed = false;
  const relTo = (from, abs) => path.relative(from, abs).split(path.sep).join("/");
  const addBase = (abs) => {
    for (const p of [abs, realpathOrNull(abs)]) {
      if (p && !bases.includes(p)) bases.push(p);
    }
    if (bases.length > MAX_CD_BASES) {
      throw cdNotFollowed(`the command changes into more directories than the ${MAX_CD_BASES} the hook follows`);
    }
  };
  const insideProtectedDir = (abs) => {
    for (const p of [abs, realpathOrNull(abs)]) {
      if (!p) continue;
      for (const r of roots) {
        const rel = relTo(r, p);
        const lower = rel.toLowerCase();
        if (PROTECTED_DIR_ROOTS.some((d) => lower === d || lower.startsWith(d + "/"))) return rel;
      }
    }
    return null;
  };
  const check = (word) => {
    for (const part of [word, ...String(word).split(/[=:,]/)]) {
      if (!part) continue;
      for (const base of bases) {
        for (const p of lib.protectedPathsNamedIn(relTo(root, path.resolve(base, part)))) {
          hits.add(p);
          if (!reachedBy.has(p)) reachedBy.set(p, new Set());
          reachedBy.get(p).add(String(word));
          // The specific part (the whole word or a =/:/, split piece) that resolved to p, with its
          // word. @see backlog.fix.off-rail-exemption-per-part-full-path
          if (!reachedParts.has(p)) reachedParts.set(p, new Map());
          reachedParts.get(p).set(`${String(word)}\u0000${String(part)}`, { word: String(word), part: String(part) });
        }
      }
    }
  };
  const enter = (target, kind, isCd) => {
    if (target === undefined || target === "" || target === "-" || /^[+-]\d+$/.test(target)
      || /[$~`*?[{]/.test(target)) {
      throw cdNotFollowed(`the target of ${kind} is not a literal path (it is missing, -, a +N or -N stack index, or holds $, ~, a backtick, a glob character or {)`);
    }
    if (target.startsWith("-")) {
      throw cdNotFollowed(`the target of ${kind} is ${target}, which begins with - and may be an option rather than a directory`);
    }
    if (isCd && process.env.CDPATH && !path.isAbsolute(target) && target !== "." && target !== ".."
      && !target.startsWith("./") && !target.startsWith("../")) {
      throw cdNotFollowed(`CDPATH is set in the hook's environment and the target of ${kind} is relative without a ./ or ../ prefix, so the shell may resolve it against a CDPATH entry`);
    }
    for (const base of [...bases]) {
      const next = path.resolve(base, target);
      const inside = insideProtectedDir(next);
      if (inside) entered.add(inside);
      addBase(next);
    }
    followed = true;
  };
  const walk = (text, depth) => {
    textNotFollowed(text);
    const parenCause = parenGlobCause(text, depth > 0);
    if (parenCause) throw Object.assign(cdNotFollowed(parenCause), { parenGlob: true });
    for (const words of shellSegments(text)) {
      let k = 0;
      while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])) k++;
      while (k < words.length && COMMAND_PREFIX_WORDS.has(words[k])) k++;
      const cmd = words[k];
      if (cmd !== undefined && SUBSTITUTION_CHARS.test(cmd)) {
        throw cdNotFollowed("the command word is built by parameter or command substitution, so it may be cd or pushd");
      }
      if (cmd === "source" || cmd === ".") {
        throw cdNotFollowed(`it runs ${cmd}, whose script can change directory where the hook cannot see it`);
      }
      if (cmd === "eval" && words.slice(k + 1).some((w) => SUBSTITUTION_CHARS.test(w))) {
        throw cdNotFollowed("eval runs text built by parameter or command substitution, which may hold a cd or pushd");
      }
      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        textNotFollowed(word);
        if (SHELL_STRING_CHARS.test(word)) {
          if (depth >= MAX_SHELL_STRING_DEPTH) {
            throw cdNotFollowed(`quoted shell strings nest more than ${MAX_SHELL_STRING_DEPTH} levels deep, so a cd or pushd inside them cannot be found`);
          }
          walk(word, depth + 1);
        }
        check(word);
        if (word === "-C" || /^-[A-Za-z]+C$/.test(word)) {
          enter(words[i + 1], `the directory option ${word}`, false);
          continue;
        }
        if (/^-C./.test(word)) {
          enter(word.slice(2), "the directory option -C", false);
          continue;
        }
        // -xCdir: whether C or an earlier letter of the cluster takes the rest as its value depends on
        // the tool, so the hook cannot tell which directory, if any, is entered.
        if (/^-[A-Za-z]+C./.test(word)) {
          throw cdNotFollowed(`the option cluster ${word} holds C with more text after it, and the hook cannot tell whether that text is a directory -C enters`);
        }
        const eq = word.indexOf("=");
        const name = eq === -1 ? word : word.slice(0, eq);
        if (CHDIR_LONG_OPTIONS.has(name)) {
          enter(eq === -1 ? words[i + 1] : word.slice(eq + 1), `the directory option ${name}`, false);
          continue;
        }
        if (isChdirLongOption(name)) {
          throw cdNotFollowed(`${name} may be an abbreviation of a directory option (${CHDIR_OPTION_NAMES.join(", ")}), which the hook does not follow`);
        }
        if (!CD_COMMANDS.has(word)) continue;
        if (depth > 0) {
          throw cdNotFollowed("it is inside a quoted shell string (such as bash -c, sh -c or eval), which the hook does not follow");
        }
        let j = i + 1;
        while (j < words.length && /^-[LPe@]+$/.test(words[j])) j++;
        if (words[j] === "--") j++;
        const operands = words.slice(j);
        // zsh also takes -q and -s, and its cd OLD NEW and pushd OLD NEW enter the current directory
        // with NEW put in place of OLD. Neither shape is followed.
        const option = operands.find((w) => /^-./.test(w) && !/^-\d+$/.test(w));
        if (option !== undefined) {
          throw cdNotFollowed(`${word} is given ${option}, an option the hook does not follow (it follows only -L, -P, -e, -@ and -- before the directory)`);
        }
        if (operands.length > 1) {
          throw cdNotFollowed(`${word} is given ${operands.length} operands, and under zsh ${word} OLD NEW enters the current directory with NEW put in place of OLD, which the hook does not follow`);
        }
        enter(operands[0], word, true);
      }
    }
  };
  addBase(root);
  if (inputCwd) addBase(inputCwd);
  walk(command, 0);
  const reached = {};
  for (const [p, words] of reachedBy) reached[p] = [...words];
  const parts = {};
  for (const [p, byKey] of reachedParts) parts[p] = [...byKey.values()];
  return { hits: [...hits], entered: [...entered], followed, reachedBy: reached, reachedParts: parts };
}

// blockedProtectedPaths takes main()'s walk hits as a parameter and protectedDenyText takes main()'s
// walk result, so neither walks the command a second time.

// main() walks the command once with walkCommand, before blockedProtectedPaths, and takes the
// directories entered inside .rks or .routekit, the walk hits and the followed flag from that one
// result. A walk error is denied there with its own reason, so no entered directory, walk hit or
// followed line is ever reported that the walk did not observe (R4).

/**
 * Protected rks paths the command may touch that this session does not exempt, and the exempt config
 * paths the command does not write in full. walkHits and reachedBy are the hits and per-path reaching
 * words of main()'s one walk of the command; this function does not walk the command again.
 *
 * Returns { blocked, unwritten }. blocked lists the paths no allowedFiles entry exempts. unwritten
 * lists, in a separate pass with no shared mutable state, each config path an allowedFiles entry
 * names whose full path is not written: { path, cause: "not_written" } when the command does not
 * write it as a bounded exact-case occurrence, or { path, cause: "word", words } naming the words that
 * reach it without themselves writing it, or { path, cause: "part", parts } naming each { word, part }
 * whose =/:/, split part resolved to it without itself writing it while the whole word does, or,
 * when those three pass, { path, cause: "joined", word, delimiter } for an occurrence joined to other
 * text by ':' or ',' (or followed by '=') in a reaching word (word) or in the command (word null).
 * main() denies on unwritten where it would otherwise allow.
 *
 * Any error inside is caught here and treated as "all named paths blocked" (never reaches
 * main().catch): the hits collected before the throw together with walkHits, or, when no hit was
 * collected before the throw, every protected path together with walkHits.
 */
function blockedProtectedPaths(command, lib, walkHits, reachedBy = {}, reachedParts = {}) {
  let hits = new Set();
  try {
    hits = new Set(lib.protectedPathsNamedIn(command));
    for (const inv of gitInvocations(command)) {
      if (!PATHSPEC_SUBCOMMANDS.has(inv.sub)) continue;
      let afterDashDash = false;
      for (let i = inv.idx + 1; i < inv.words.length; i++) {
        const w = inv.words[i];
        if (!afterDashDash && w === "--") { afterDashDash = true; continue; }
        if (!afterDashDash && w.startsWith("-")) continue;
        for (const p of lib.pathspecProtectedPaths(w, PROJECT_DIR, inv.base)) hits.add(p);
      }
    }
    // The walk hits go into a separate set, so hits holds only what was collected here and the catch
    // below can tell whether any of it was collected before a throw.
    const all = new Set([...hits, ...walkHits]);
    if (!all.size) return { blocked: [], unwritten: [] };
    const exempt = lib.exemptConfigPaths(PROJECT_DIR);
    const exemptNamed = (p) => exempt instanceof Set && exempt.has(p)
      && lib.PROTECTED_CONFIG_PATHS.includes(p)
      && namedInExactCase(command, p);
    const blocked = [...all].filter((p) => !exemptNamed(p));
    // Separate pass: an exempt path dropped from blocked whose full path is not written in the whole
    // command, or that a word reaches without itself writing the full path.
    const unwritten = [];
    for (const p of all) {
      if (!exemptNamed(p)) continue;
      if (!writtenInFullExactCase(command, p)) {
        unwritten.push({ path: p, cause: "not_written" });
        continue;
      }
      const words = (Object.hasOwn(reachedBy, p) ? reachedBy[p] : [])
        .filter((w) => !writtenInFullExactCase(w, p));
      if (words.length) {
        unwritten.push({ path: p, cause: "word", words });
        continue;
      }
      // Per-part check, on top of the whole-command and whole-word checks: every part that resolved
      // to p must itself write p in full, so a different occurrence in the same word cannot satisfy
      // it. @see backlog.fix.off-rail-exemption-per-part-full-path
      const parts = (Object.hasOwn(reachedParts, p) ? reachedParts[p] : [])
        .filter((x) => !writtenInFullExactCase(x.part, p));
      if (parts.length) {
        unwritten.push({ path: p, cause: "part", parts });
        continue;
      }
      // Delimiter check, only after the three checks above pass: an occurrence of p joined to other
      // text by ':' or ',' (or followed by '=') is one value the program may split or read another
      // way, so the command does not unambiguously write exactly p. A reaching word or part holding
      // the joined occurrence is named; otherwise the command holds it.
      // @see backlog.fix.off-rail-exemption-joined-delimiter-deny
      const reaching = [
        ...(Object.hasOwn(reachedBy, p) ? reachedBy[p] : []),
        ...(Object.hasOwn(reachedParts, p) ? reachedParts[p] : []).map((x) => x.part),
      ];
      let joined = null;
      for (const w of reaching) {
        const delimiter = joinedDelimiter(w, p);
        if (delimiter !== null) { joined = { word: String(w), delimiter }; break; }
      }
      if (joined === null) {
        const delimiter = joinedDelimiter(command, p);
        if (delimiter !== null) joined = { word: null, delimiter };
      }
      if (joined !== null) unwritten.push({ path: p, cause: "joined", word: joined.word, delimiter: joined.delimiter });
    }
    return { blocked, unwritten };
  } catch {
    const before = hits.size ? [...hits] : [...(lib.PROTECTED_CONFIG_PATHS || []), ...(lib.PROTECTED_STATE_PATHS || [])];
    return { blocked: [...new Set([...before, ...walkHits])], unwritten: [] };
  }
}

/**
 * Deny reason and context for protected paths. walked is main()'s walk result, or null where the walk
 * did not complete (the parenGlob call site in main()). The followed-context line is emitted only
 * when that observed result reports followed === true; no second walk is run, and no walk error is
 * turned into "not followed" here (R4).
 */
function protectedDenyText(paths, lib, walked) {
  const config = paths.filter((p) => lib.PROTECTED_CONFIG_PATHS.includes(p));
  const notes = lib.PROTECTED_STATE_NOTES && typeof lib.PROTECTED_STATE_NOTES === "object" ? lib.PROTECTED_STATE_NOTES : {};
  const hasNote = (p) => Object.prototype.hasOwnProperty.call(notes, p);
  const noted = paths.filter((p) => !lib.PROTECTED_CONFIG_PATHS.includes(p) && hasNote(p));
  const state = paths.filter((p) => !lib.PROTECTED_CONFIG_PATHS.includes(p) && !hasNote(p));
  const reason = `Off-rail: this command names protected rks file(s): ${paths.join(", ")}. `
    + "A command line cannot be proven read-only, so any off-rail Bash command naming a protected path is denied, even a read-only one.";
  const lines = [`Protected rks file(s) named: ${paths.join(", ")}.`];
  if (config.length) {
    lines.push(`${config.join(", ")}: to change ${config.length === 1 ? "it" : "them"}, build a story whose targetFiles lists the exact path guardrails-off (an exact allowedFiles entry of this off-rail session exempts it), or ask the user to edit the file directly.`);
  }
  if (state.length) {
    lines.push(`${state.join(", ")}: runtime state written only by the rks MCP server; no Bash command may write ${state.length === 1 ? "it" : "them"}, and no allowedFiles entry exempts ${state.length === 1 ? "it" : "them"}.`);
  }
  for (const p of noted) {
    lines.push(`${p}: ${notes[p].what}, written only by ${notes[p].writers}; no Bash command may write it, and no allowedFiles entry exempts it. ${notes[p].route}`);
  }
  if (walked && walked.followed === true) {
    lines.push("A cd, pushd or directory option (-C, --directory, --cwd, --prefix, --work-tree or --dir) in the command was followed: every later word is also checked as a path under each directory the command may change into, and under the hook input cwd.");
  }
  lines.push("To read a protected file, use the Read tool.");
  lines.push("For git checkout or git restore, narrow the pathspec to the files you mean (a pathspec of ., a protected directory, a glob or pathspec magic can reach protected files).");
  return { reason, context: lines.join("\n") };
}

/**
 * Git words in text vs git commands (backlog.fix.off-rail-git-text-read-as-command).
 * Only consulted after the text match above found a git write. Sorts the command into:
 *   "mention" (group 2, allowed): one simple cat/tee/echo/printf/grep command, no variable
 *     assignment before it, every git word inside single quotes, inside double quotes holding no
 *     $, backtick or backslash, or in the body of one heredoc whose delimiter is quoted; quotes
 *     balance and nothing follows the heredoc end line.
 *   "script" (group 3, denied with an honest message): the same shape, with the command word
 *     python/python3/node/perl/sed/awk.
 *   "command" (group 1, today's deny and redirect): everything else. Any doubt is "command",
 *     and the caller treats a throw as "command".
 * Shells (sh, bash, eval, xargs, env, ssh, ...) are never group 2 or 3. Lexical only.
 */
const MENTION_COMMANDS = new Set(["cat", "tee", "echo", "printf", "grep"]);
const SCRIPT_COMMANDS = new Set(["python", "python3", "node", "perl", "sed", "awk"]);

function classifyGitMention(command) {
  const text = String(command);
  const tokens = []; // { text, quoted, fullyQuoted }
  let unquoted = "";
  let cur = null;
  let quote = null;
  let heredoc = null; // { delim, stripTabs }
  let heredocPending = null; // { stripTabs } once << is read, until its delimiter token
  let heredocCount = 0;
  let i = 0;
  const flush = () => {
    unquoted += " ";
    if (cur === null) return true;
    if (heredocPending) {
      if (!cur.fullyQuoted || !/^[A-Za-z0-9_.-]+$/.test(cur.text)) return false;
      heredoc = { delim: cur.text, stripTabs: heredocPending.stripTabs };
      heredocPending = null;
    } else {
      tokens.push(cur);
    }
    cur = null;
    return true;
  };
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else if (ch === "\n" || ch === "\r") return "command";
      else cur.text += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "$" || ch === "`" || ch === "\\" || ch === "\n" || ch === "\r") return "command";
      else cur.text += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (cur === null) cur = { text: "", quoted: true, fullyQuoted: true };
      else { cur.quoted = true; cur.fullyQuoted = false; }
      quote = ch;
      continue;
    }
    if (ch === "\n") { if (!flush()) return "command"; i++; break; }
    if (ch === " " || ch === "\t") { if (!flush()) return "command"; continue; }
    if (";&|()$`\\\r".includes(ch)) return "command";
    if (ch === "<") {
      if (text[i + 1] !== "<" || text[i + 2] === "<") return "command";
      if (!flush()) return "command";
      heredocCount++;
      if (heredocCount > 1) return "command";
      i++;
      let stripTabs = false;
      if (text[i + 1] === "-") { stripTabs = true; i++; }
      heredocPending = { stripTabs };
      continue;
    }
    if (ch === ">") {
      if (!flush()) return "command";
      if (text[i + 1] === ">") i++;
      if (text[i + 1] === "(" || text[i + 1] === "&") return "command";
      tokens.push({ text: ">", quoted: false, fullyQuoted: false, redirect: true });
      unquoted += " > ";
      continue;
    }
    if (cur === null) cur = { text: "", quoted: false, fullyQuoted: false };
    else if (cur.fullyQuoted) cur.fullyQuoted = false;
    cur.text += ch;
    unquoted += ch;
  }
  if (quote) return "command";
  if (!flush()) return "command";
  if (heredocPending) return "command";

  const rest = text.slice(i);
  if (heredoc) {
    const lines = rest.split("\n");
    const end = lines.findIndex((l) => (heredoc.stripTabs ? l.replace(/^\t+/, "") : l) === heredoc.delim);
    if (end === -1) return "command";
    if (lines.slice(end + 1).join("\n").trim() !== "") return "command";
  } else if (rest.trim() !== "") {
    return "command";
  }

  if (/\bgit\b/i.test(unquoted)) return "command";
  const first = tokens[0];
  if (!first || first.quoted || first.redirect) return "command";
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first.text)) return "command";
  if (MENTION_COMMANDS.has(first.text)) return "mention";
  if (SCRIPT_COMMANDS.has(first.text)) return "script";
  return "command";
}

/**
 * Write verbs behind git global options (backlog.fix.off-rail-git-global-option-hides-push).
 * The regex in extractGitSubcommands takes the first word after git as the verb, so
 * `git -C dir push` reads as "-c". This ADDS the verbs gitInvocations finds after global options
 * and never removes a regex result: per verb, the result holds max(regex count, invocation count),
 * so a verb both parsers see (a plain tag listing) is not counted twice for dropReadOnlyTag.
 * Any error keeps the regex list unchanged.
 */
function writeVerbsWithGlobalOptions(command) {
  const regexOps = extractGitSubcommands(command).filter((sc) => WRITE_SUBCOMMANDS.has(sc));
  try {
    const invCount = new Map();
    for (const inv of gitInvocations(command)) {
      if (WRITE_SUBCOMMANDS.has(inv.sub)) invCount.set(inv.sub, (invCount.get(inv.sub) || 0) + 1);
    }
    const ops = [...regexOps];
    for (const [verb, n] of invCount) {
      const have = ops.filter((op) => op === verb).length;
      for (let k = have; k < n; k++) ops.push(verb);
    }
    return ops;
  } catch {
    return regexOps;
  }
}

/**
 * isDestructiveCheckout, plus the same shape behind global options (`git -C dir checkout -- .`).
 * Matches only `checkout` followed IMMEDIATELY by `--`, as the text match does; a checkout of a
 * commit followed by `-- <path>` is left to the protected-path check. Any error falls back to the
 * text match.
 */
function isDestructiveCheckoutAny(command) {
  if (isDestructiveCheckout(command)) return true;
  try {
    return gitInvocations(command).some((inv) => inv.sub === "checkout" && inv.words[inv.idx + 1] === "--");
  } catch {
    return false;
  }
}

/**
 * Git commands that only look, behind a write verb
 * (backlog.fix.offrail-read-only-git-refusal-keeps-session-open): git stash list, git stash show
 * and git apply --check. They stay refused. This ONLY picks the refusal text. Unlike
 * dropReadOnlyTag it never changes writeOps, because an empty writeOps lets the command run.
 */
const LOOKING_GUIDANCE = {
  "git stash list":
    "To list stashes, call mcp__rks__rks_stash with the projectId, action: \"list\" and this session's _governorToken. Always pass the action: leaving it out saves a stash instead of listing.",
  "git stash show":
    "No rks tool shows the contents of a stash yet. If you need that answer, ask the user to run the command and paste the output.",
  "git apply --check":
    "No rks tool checks a patch yet. If you need that answer, ask the user to run the command and paste the output.",
};
const APPLY_CHECK_FLAGS = new Set([
  "--check", "--stat", "--numstat", "--summary", "--index", "--cached", "--recount",
  "-v", "--verbose", "-q", "--quiet", "-R", "--reverse",
]);
const APPLY_CHECK_JOINED_OPTS = /^(?:-p\d+|--(?:directory|exclude|include|whitespace)=.*)$/;

/**
 * One LOOKING_GUIDANCE key per looking form in the command. An apply counts only with --check
 * spelled in full and no option outside the two lists above: --apply, --no-check and shortened
 * spellings can make git apply the patch. The caller compares the count with writeOps.
 */
function lookingGitForms(command) {
  const forms = [];
  for (const { sub, idx, words } of gitInvocations(command)) {
    const args = words.slice(idx + 1);
    if (sub === "stash" && (args[0] === "list" || args[0] === "show")) {
      forms.push(`git stash ${args[0]}`);
    } else if (sub === "apply") {
      const end = args.indexOf("--");
      const opts = (end === -1 ? args : args.slice(0, end)).filter((w) => w.startsWith("-") && w !== "-");
      const known = (w) => APPLY_CHECK_FLAGS.has(w) || APPLY_CHECK_JOINED_OPTS.test(w);
      if (opts.includes("--check") && opts.every(known)) forms.push("git apply --check");
    }
  }
  return forms;
}

/** Existing ship/discard routing, after the git-words-in-text sort (classifyGitMention). */
function routeGitWrite(command, out) {
  if (!/\bgit\s+/i.test(command)) return;

  // Write verbs from the text match, plus any hidden behind a global option such as -C.
  // Read-only git tag forms are dropped here (see the git tag classification comment above).
  const writeOps = dropReadOnlyTag(writeVerbsWithGlobalOptions(command), command);

  // Also check for destructive checkout
  const destructiveCheckout = isDestructiveCheckoutAny(command);
  if (destructiveCheckout) {
    writeOps.push("checkout --");
  }

  if (writeOps.length === 0) {
    // Not a git write: nothing to route; main() denies it next (offrail_bash_undeclared).
    return;
  }

  const ops = [...new Set(writeOps)].join(", ");

  // Git words that only appear in text (backlog.fix.off-rail-git-text-read-as-command).
  // Any error in the sort is group 1: today's deny and redirect.
  let kind = "command";
  try {
    kind = classifyGitMention(command);
  } catch {
    kind = "command";
  }
  if (kind === "mention") return; // plain-text mention: not routed; main() denies it next (offrail_bash_undeclared)
  if (kind === "script") {
    writeDeny(
      `Off-rail: this command's text holds git words (git ${ops}). The hook does not know whether this script would run them, so it denied the command. Nothing was run, and the off-rail session is still open.`,
      "Nothing was run; the off-rail session is still open. To write or change text that mentions git commands, use the Edit or Write tool instead of a script.",
    );
    return;
  }

  const { getProjectId, buildRedirectOutput, denyWithRedirect } = out;
  const projectId = getProjectId();

  // Every git write found only looks: refuse it without reading it as "I'm finished". Any doubt or
  // error leaves `looking` null, and the ship/discard routing below refuses the command as before.
  let looking = null;
  try {
    const forms = lookingGitForms(command);
    if (forms.length === writeOps.length) {
      const names = [...new Set(forms)];
      looking = {
        reason: `Off-rail: ${names.join(" and ")} is refused even though it only looks. Nothing was run, and the off-rail session is still open. Carry on with the work.`,
        context: [
          "Nothing was run; the off-rail session is still open. This refusal does not mean the work is finished.",
          ...names.map((name) => LOOKING_GUIDANCE[name]),
        ].join("\n"),
      };
    }
  } catch {
    looking = null;
  }
  if (looking) {
    try {
      out.emitGuardrailBump({ reason: looking.reason, blockedTool: "Bash", projectId });
    } catch {
      // the event is best-effort; the refusal is not
    }
    writeDeny(looking.reason, looking.context);
    return;
  }

  // Route by INTENT. A DISCARD gesture (reset / restore / stash / clean / `checkout -- <path>`)
  // means "throw this off-rail work away" → rks_guardrails_abort. Anything else (commit / push /
  // merge / apply / am / …) means "ship it" → rks_guardrails_on. This split is what gives off-rail
  // a real abort path instead of forcing every git-write gesture into a ship.
  const isDiscard =
    writeOps.some((op) => DISCARD_SUBCOMMANDS.has(op)) || destructiveCheckout;

  if (isDiscard) {
    denyWithRedirect(buildRedirectOutput({
      reason: `Off-rail: raw git ${ops} is disabled. This looks like you want to DISCARD the off-rail work — use rks_guardrails_abort (throws away all changes + restores hooks, no commit/push).`,
      agent: "mcp__rks__rks_guardrails_abort",
      agentParams: { projectId },
      instructions: [
        "Call mcp__rks__rks_guardrails_abort with the projectId and the _governorToken of the session that called rks_guardrails_off to discard all off-rail changes (hard reset to the session-start commit), restore the hooks, and end the session WITHOUT committing or pushing.",
        "If you actually meant to KEEP and ship the work, call mcp__rks__rks_guardrails_on with the same projectId and _governorToken instead.",
      ],
      project: projectId,
    }));
    return;
  }

  denyWithRedirect(buildRedirectOutput({
    reason: `Looks like you're done with your changes — completing the off-rail session (git ${ops} detected).`,
    agent: "mcp__rks__rks_guardrails_on",
    agentParams: { projectId },
    instructions: [
      "Call mcp__rks__rks_guardrails_on with the projectId and the _governorToken of the session that called rks_guardrails_off to commit, branch, open a PR, merge, and complete the cycle automatically.",
      "If you meant to THROW AWAY this off-rail work instead, call mcp__rks__rks_guardrails_abort with the same projectId and _governorToken.",
    ],
    project: projectId,
  }));
}

/**
 * Presence probe (isOffRailActive and the error paths): true only when .routekit/hooks.bak is positively absent (lstat throws ENOENT),
 * i.e. off-rail is provably not active. lstat does not follow a symlink, so a dangling or
 * self-referential symlink counts as present; any other outcome is not proof.
 */
function offRailPositivelyInactive() {
  try {
    fs.lstatSync(HOOKS_BAK);
    return false;
  } catch (err) {
    return err?.code === "ENOENT";
  }
}

/**
 * Error-path refusal. Exits 0 only when off-rail is positively inactive (the on-rail policy is
 * "allow everything"); otherwise writes the reason to stderr and exits 2. Exit 2 is used here, not
 * writeDeny's stdout JSON + exit 0, because an exit-2 block does not depend on the client parsing
 * stdout. Builtin-only: no import, no telemetry.
 */
function failClosedOnError(detail) {
  if (offRailPositivelyInactive()) process.exit(0);
  process.stderr.write(`\nblock-git-during-off-rail: command denied fail-closed while an off-rail session may be active: ${detail}\n\n`);
  process.exit(2);
}

/**
 * The error's constructor name when it is 1 to 64 ASCII letters, otherwise "unknown". The fail-closed
 * paths use it so that no error message, thrown value or payload text reaches stderr
 * (backlog.fix.offrail-bash-deny-undeclared-commands, Solution 9).
 */
function errorClassName(err) {
  let name = "";
  try {
    name = err && err.constructor && typeof err.constructor.name === "string" ? err.constructor.name : "";
  } catch {
    name = "";
  }
  return /^[A-Za-z]{1,64}$/.test(name) ? name : "unknown";
}

/**
 * True only when .rks/active-scope.json under PROJECT_DIR is a regular file (lstat, so a symlink is
 * not followed) that parses as a JSON object with a non-empty allowedFiles array. Any other outcome
 * (absent, symlink, unreadable, unparseable, empty) is "no session". The result selects the deny
 * text only; it never admits a command (backlog.fix.offrail-bash-deny-no-session-route).
 */
function offRailSessionScopePresent() {
  try {
    const scopePath = path.join(PROJECT_DIR, ".rks", "active-scope.json");
    if (!fs.lstatSync(scopePath).isFile()) return false;
    const scope = JSON.parse(fs.readFileSync(scopePath, "utf8"));
    return scope !== null && typeof scope === "object" && Array.isArray(scope.allowedFiles)
      && scope.allowedFiles.length > 0;
  } catch {
    return false;
  }
}

// Static deny texts. No part of the command, of an error or of the payload is ever placed in them.
const OFFRAIL_BASH_WHY = "This hook is given the command text, not the shell setup the host may run before it: under Claude Code the CLAUDE_ENV_FILE contents run as shell code before every Bash command and a PreToolUse hook is not given that file, and for a Cursor Shell command the hook reads no such setup either. So this hook cannot show that any command, git reads included, runs no program it did not approve. There is no allow list.";
const OFFRAIL_UNDECLARED_REASON = `Off-rail (offrail_bash_undeclared): every Bash command is denied during an off-rail session. Nothing was run, and the off-rail session is still open: this is not a completion signal, so carry on with the work. ${OFFRAIL_BASH_WHY}`;
const OFFRAIL_UNDECLARED_CONTEXT = [
  "Run the story's tests (vitest on its testFiles, by tier), sync-hooks and the story's `## Off-rail Commands` entries through mcp__rks__rks_offrail_run with a commandId from the session scope.",
  "A command the session scope does not declare is fixed by amending the story's `## Off-rail Commands` section and re-running QA and ARCH, never by asking for a one-off approval.",
  "Read, edit and write files with the Read, Edit and Write tools. Get the branch and changed paths from mcp__rks__rks_git_state, the working-tree patch with blob ids or a file at a commit from mcp__rks__rks_offrail_git_read, and the stash list from mcp__rks__rks_stash with action \"list\".",
  "Check the work with mcp__rks__rks_guardrails_review_preview; finish it with mcp__rks__rks_guardrails_on or discard it with mcp__rks__rks_guardrails_abort, passing the _governorToken of the session that called rks_guardrails_off.",
].join(" ");
const OFFRAIL_NO_SESSION_REASON = `Off-rail (offrail_bash_no_session): .routekit/hooks.bak exists but no off-rail session owns it (no valid .rks/active-scope.json), so every Bash command is denied. Nothing was run, and mcp__rks__rks_offrail_run would refuse because there is no off-rail session. ${OFFRAIL_BASH_WHY}`;
const OFFRAIL_NO_SESSION_CONTEXT = [
  "(a) Start a Governor with mcp__rks__rks_governor_init, which reports a hooks.bak that no off-rail session owns (orphanGuardrails) and restores it when its rule allows, or ask the user to put the hooks back.",
  "(b) For work on a story, open an off-rail session with mcp__rks__rks_governor_init carrying the problemId, then mcp__rks__rks_guardrails_off, and run commands through mcp__rks__rks_offrail_run.",
  "Read, edit and write files with the Read, Edit and Write tools.",
].join(" ");

/**
 * Deny every off-rail Bash/Shell command that routeGitWrite did not route. `failed` lists the guarded
 * modules that could not be loaded (fixed module names, never command text). Never returns: writeDeny
 * exits 0 with a deny, and a throw reaches main().catch, which denies fail-closed. The trailing throw
 * makes that structural: if writeDeny ever returned, execution still cannot reach the checks after the call.
 */
function denyOffRailBash(failed) {
  let session = false;
  try {
    session = offRailSessionScopePresent();
  } catch {
    session = false;
  }
  const loadNote = failed.length
    ? ` The hook also could not load ${failed.join(" and ")} (re-sync the hooks); the deny does not depend on them.`
    : "";
  if (session) writeDeny(`${OFFRAIL_UNDECLARED_REASON}${loadNote}`, OFFRAIL_UNDECLARED_CONTEXT);
  writeDeny(`${OFFRAIL_NO_SESSION_REASON}${loadNote}`, OFFRAIL_NO_SESSION_CONTEXT);
  throw new Error("denyOffRailBash: writeDeny returned");
}

async function main() {
  let hookData;
  try {
    hookData = await readStdinJson();
  } catch (err) {
    failClosedOnError(`stage payload (${errorClassName(err)}).`);
  }
  // Guarded dynamic import: this hook keeps only node: builtin static imports so a lone copy
  // with no lib/ still loads. If the predicate cannot load, the hook enforces as before.
  try {
    const { shouldStandAside } = await import("../lib/cursor-import-stand-aside.mjs");
    if (shouldStandAside({ payload: hookData })) process.exit(0);
  } catch {
    // predicate unavailable: do not stand aside
  }
  // Only enforce on Bash tool
  // Cursor's Shell tool is Bash (canonical map: ../lib/cursor-tool-name.mjs). Checked inline: this
  // hook keeps only Node-builtin static imports, and a lone copy with no lib/ must still deny.
  // A payload that is not a JSON object cannot be classified: deny unless off-rail is positively inactive.
  if (hookData === null || typeof hookData !== "object") failClosedOnError("the hook payload is not a JSON object.");
  if (hookData.tool_name !== "Bash" && hookData.tool_name !== "Shell") process.exit(0);

  const command = String((hookData.tool_input || {}).command || "");

  // Only enforce during off-rail sessions
  if (!isOffRailActive()) process.exit(0);

  // Guarded loads: a failure here never aborts the process (a static import would exit 1, which
  // Claude Code treats as a non-blocking error, i.e. an allow).
  let out = null;
  try {
    const mod = await import("./hook-output.mjs");
    if (typeof mod.buildRedirectOutput === "function" && typeof mod.denyWithRedirect === "function"
      && typeof mod.getProjectId === "function") out = mod;
  } catch {
    out = null;
  }
  let lib = null;
  try {
    const mod = await import("../lib/protected-rks-paths.mjs");
    if (Array.isArray(mod.PROTECTED_CONFIG_PATHS) && Array.isArray(mod.PROTECTED_STATE_PATHS)
      && typeof mod.protectedPathsNamedIn === "function" && typeof mod.pathspecProtectedPaths === "function"
      && typeof mod.exemptConfigPaths === "function") lib = mod;
  } catch {
    lib = null;
  }

  // Existing ship/discard routing runs first, exactly as before.
  if (out) routeGitWrite(command, out);

  // Every other off-rail Bash/Shell command is denied, whether or not the guarded modules loaded
  // (backlog.fix.offrail-bash-deny-undeclared-commands). No allow list: while shell setup the hook is not
  // given (under Claude Code, the CLAUDE_ENV_FILE contents) can run before each command, no command
  // can be shown to run no program. The checks
  // below are kept but are not reached off-rail (Open question 1 for ARCH).
  denyOffRailBash([!out && "system/hook-output.mjs", !lib && "lib/protected-rks-paths.mjs"].filter(Boolean));

  // The command starts in the hook input cwd. Without an absolute cwd the hook cannot tell where
  // relative paths land, so it fails closed. backlog.fix.protect-rks-state-and-mcp-json-every-posture
  if (typeof hookData.cwd !== "string" || !path.isAbsolute(hookData.cwd)) {
    writeDeny(
      "Off-rail: denied fail-closed because the hook input carries no absolute cwd, so the hook cannot tell which directory this command starts in or where its relative paths land.",
      "The command itself was not judged. This is a hook input problem: report it to the user instead of retrying the command in another form. To read a file, use the Read tool.",
    );
  }
  inputCwd = path.resolve(hookData.cwd);
  // The command is walked once, and that one result serves every change-of-directory check below. A
  // change of directory the hook cannot follow is denied with its own cause, and any other walk error
  // with its own fail-closed reason, never as a list of protected paths or a directory entered that
  // the hook did not observe (R4/R9).
  let walked;
  try {
    walked = walkCommand(command, lib);
  } catch (err) {
    // A ( or ) that may be part of a glob group is reported as what it is, whether or not the command
    // changes directory. When the command also names a never-exemptible state entry, the protected-path
    // reason is given instead, because it reports what the hook observed; config entries are left out
    // here because an allowedFiles entry may exempt them (R4).
    if (err && err.parenGlob) {
      let named = [];
      try {
        named = [...lib.protectedPathsNamedIn(command)].filter((p) => lib.PROTECTED_STATE_PATHS.includes(p));
      } catch {
        named = [];
      }
      if (named.length) {
        // The followed-context line is omitted here because no walk result was observed: the walk
        // threw parenGlob, so null is passed instead of the result of a second walk (R4).
        const { reason, context } = protectedDenyText(named, lib, null);
        writeDeny(reason, context);
      }
      writeDeny(
        `Off-rail: this command could not be followed: ${err.message}. The hook cannot tell which paths or directories the command reaches, so the command is denied.`,
        "Write every path and directory literally, with no ( or ) inside or right after a word. Only a ( that opens a subshell at the start of a command, as in (cd src && ls), or a $( substitution, and a ) followed by a space, an operator or the end of the command, pass this check. A parenthesis inside quoted text is checked the same way, because the hook reads quoted text holding a parenthesis as a possible bash -c, sh -c or eval string. To read a file, use the Read tool.",
      );
    }
    if (err && err.cdNotFollowed) {
      writeDeny(
        `Off-rail: a change of directory (cd, pushd or another form) in this command could not be followed: ${err.message}. The hook cannot tell which paths the command reaches after it, so the command is denied.`,
        "Run the command from the project root with each path written out, or give cd or pushd exactly one literal directory outside .rks and .routekit with no option other than -L, -P, -e or -@, or give -C or a directory option spelled in full a literal directory outside them. Off-rail, a cd or pushd inside bash -c, sh -c, eval or another quoted shell string, source, ., chdir, CDPATH, autocd, cdablevars, an abbreviated directory option and a command word built by substitution are always denied. To read a file, use the Read tool.",
      );
    }
    writeDeny(
      `Off-rail: denied fail-closed because the hook's change-of-directory check failed with an error (${err && err.message ? err.message : String(err)}), so the hook could not check whether this command enters .rks or .routekit or which paths it reaches.`,
      "The command itself was not judged. This is a hook problem: report it to the user instead of retrying the command in another form. To read a file, use the Read tool.",
    );
  }
  const { blocked, unwritten } = blockedProtectedPaths(command, lib, walked.hits, walked.reachedBy, walked.reachedParts);
  if (!blocked.length) {
    // A directory entered inside .rks or .routekit can stay the working directory of later Bash
    // calls, where a relative path reaches a protected file that no later command names.
    const entered = walked.entered;
    if (!entered.length) {
      if (!unwritten.length) process.exit(0);
      const list = unwritten.map((u) => u.path).join(", ");
      // Each path is reported with the cause the hook observed for it (R1).
      const causes = unwritten.map((u) => (u.cause === "word"
        ? `${u.path} through ${u.words.map((w) => `the word ${JSON.stringify(w)}`).join(" and ")}, which does not itself write that full path`
        : u.cause === "part"
        ? `${u.path} through ${u.parts.map((x) => `the part ${JSON.stringify(x.part)} of the word ${JSON.stringify(x.word)}`).join(" and ")}, which does not itself write that full path`
        : u.cause === "joined"
        ? `${u.path} joined to other text by ${JSON.stringify(u.delimiter)} ${u.word !== null ? `in the word ${JSON.stringify(u.word)}` : "in the command"}, so the hook cannot tell that the command writes exactly that path`
        : `${u.path} without writing the full path in exact case`)).join("; ");
      writeDeny(
        `Off-rail: this command reaches ${causes}. An allowedFiles entry exempts a protected config path only when the command writes its full path (${list}) in exact case, as its own word or option value, and every word that reaches it writes it, so a path reached through the working directory or written another way is denied.`,
        "Run the command from the project root with the full path written out, in exact case. To read a file, use the Read tool.",
      );
    }
    writeDeny(
      `Off-rail: this command changes directory into ${entered.join(", ")}, inside .rks or .routekit. A directory entered there can stay the working directory of later Bash calls, so no cd, pushd or directory option may enter it off-rail.`,
      "Run the command from the project root with each path written out. To read a file, use the Read tool.",
    );
  }
  const { reason, context } = protectedDenyText(blocked, lib, walked);
  writeDeny(reason, context);
}

main().catch((err) => {
  failClosedOnError(`stage main (${errorClassName(err)}).`);
});
