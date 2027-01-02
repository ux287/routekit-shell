#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: Enforce file operation provenance
 *
 * Blocks exploration-style file operations and requires RAG-based discovery.
 * Allows legitimate operations: pre-edit reads, RAG-sourced, user-specified, plan targets.
 *
 * Covers:
 *   - Read, Glob, Grep (discovery)
 *   - Edit, Write, NotebookEdit (modification)
 *   - Bash commands that bypass above (cat, sed, echo >, etc.)
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (message to stderr)
 */
import fs from 'fs';
import path from 'path';

// Project modules load by guarded await import, never by a static import: a failed static import exits 1,
// which Claude Code treats as an allow. A rejected load, or a loaded module missing a bound export, denies
// every payload with exit 2 and a fixed reason. @see backlog.fix.read-write-tier-hooks-fail-open-on-module-load
// cursor-tool-name loads first: the stand-aside module imports it, so a failure names the module that failed.
// denyOnModuleLoadFailure is a function declaration (hoisted), defined below the stand-aside load.
let normalizeToolName;
try {
  ({ normalizeToolName } = await import("../lib/cursor-tool-name.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/cursor-tool-name.mjs");
}
if (typeof normalizeToolName !== "function") denyOnModuleLoadFailure("lib/cursor-tool-name.mjs");

// Guarded dynamic load, never a static import: a failed static import exits 1 before main() runs,
// which Claude Code treats as an allow. A failed load here denies every payload, before the parse.
let shouldStandAside = null;
try {
  const mod = await import("../lib/cursor-import-stand-aside.mjs");
  if (typeof mod.shouldStandAside !== "function") throw new Error("shouldStandAside is not a function");
  shouldStandAside = mod.shouldStandAside;
} catch {
  process.stderr.write(
    `\nenforce-read-provenance: tool call denied fail-closed because the hook could not load lib/cursor-import-stand-aside.mjs.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}

function denyOnModuleLoadFailure(moduleName) {
  process.stderr.write(
    `\nenforce-read-provenance: tool call denied fail-closed because the hook could not load ${moduleName}.\n` +
    `   Re-sync the hooks.\n\n`
  );
  process.exit(2);
}
let recordRead, getRecentReads;
try {
  ({ recordRead, getRecentReads } = await import("../lib/session-state.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/session-state.mjs");
}
if ([recordRead, getRecentReads].some((f) => typeof f !== "function")) denyOnModuleLoadFailure("lib/session-state.mjs");
let classifyReadIntent;
try {
  ({ classifyReadIntent } = await import("../lib/read-classification.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/read-classification.mjs");
}
if (typeof classifyReadIntent !== "function") denyOnModuleLoadFailure("lib/read-classification.mjs");
let redactValueSecretsOnly;
try {
  ({ redactValueSecretsOnly } = await import("../lib/redact.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/redact.mjs");
}
if (typeof redactValueSecretsOnly !== "function") denyOnModuleLoadFailure("lib/redact.mjs");
let yaml;
try {
  ({ default: yaml } = await import("../lib/js-yaml.mjs"));
} catch {
  denyOnModuleLoadFailure("lib/js-yaml.mjs");
}
if (!yaml || typeof yaml.load !== "function") denyOnModuleLoadFailure("lib/js-yaml.mjs");
let isResearchAgentOutage, emitOutageFallthrough;
try {
  ({ isResearchAgentOutage, emitOutageFallthrough } = await import("../system/hook-output.mjs"));
} catch {
  denyOnModuleLoadFailure("system/hook-output.mjs");
}
if ([isResearchAgentOutage, emitOutageFallthrough].some((f) => typeof f !== "function")) denyOnModuleLoadFailure("system/hook-output.mjs");

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const CONFIG_PATH = path.join(PROJECT_DIR, '.routekit', 'read-policy.yaml');
const TELEMETRY_DIR = path.join(PROJECT_DIR, '.routekit', 'telemetry');

// File operation tools that need provenance
const FILE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit'];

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

function isSecretBearingPath(p, projectDir) {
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

// Which refusal isSecretBearingPath gave, for the telemetry reason and the message only: the deny
// decision is isSecretBearingPath's alone. "secret_bearing_path" is returned only when a SECRET_* list
// rule was observed to match a name of the path. secretRuleMatches also refuses a ~<digit> short-name
// alias segment, which names no secret, so here each "~" before a digit is first rewritten to "-" (no
// SECRET_* list entry holds either character, so the rewrite neither adds nor removes a list match).
// Every other refusal (a control character, a ~<digit> alias with no list match, a backslash on POSIX,
// an error thrown while judging) is "secret_check_failed_closed": the check saw no secret name, so it
// does not report one. null when isSecretBearingPath admits the path.
// @see backlog.fix.read-hooks-refuse-secret-bearing-paths
function secretRefusalReason(p, projectDir) {
  if (!isSecretBearingPath(p, projectDir)) return null;
  try {
    if (typeof p !== "string" || /[\u0000-\u001f\u007f]/.test(p)) return "secret_check_failed_closed";
    if (path.sep === "/" && p.includes("\\")) return "secret_check_failed_closed";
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
        if (secretRuleMatches(candidate.map((s) => s.replace(/~(?=\d)/g, "-")))) return "secret_bearing_path";
      }
    }
    return "secret_check_failed_closed";
  } catch {
    return "secret_check_failed_closed";
  }
}

const SECRET_CHECK_FAILED_CLOSED_MESSAGE =
  '\nenforce-read-provenance: denied. The target could not be checked against the secret path ' +
  'rules (a control character, a ~<digit> short-name alias segment such as a~1 or, on POSIX, a ' +
  'backslash in a path, or an error while reading the ' +
  'call), so it is refused rather than admitted. No secret name was matched. Restate the call with ' +
  'plain paths.\n\n';

const SECRET_PATH_DENY_MESSAGE =
  '\nenforce-read-provenance: denied. The target names a secret-bearing file (.env*, .mcp.json, ' +
  '.dev.vars*, *.pem, *.key, credentials*, .npmrc, .pypirc, config/database.yml, or a path under ' +
  'secrets/, credentials/, .aws/ or .ssh/). These files are refused in every mode, and no agent reads ' +
  'them for you. Ask the user for the specific non-secret value you need.\n\n';

/**
 * The targets a call names, for the secret-bearing path check: Read, its file_path and path; Grep,
 * its path and glob (its pattern is a regex, not a path); Glob, its path and pattern; Bash, every path
 * detectBashFileOps derives. Any other tool names none. A throw answers null, which the caller
 * refuses as secret_check_failed_closed (fail closed, with no claim that a secret name was seen).
 */
function secretCheckTargets(toolName, toolInput) {
  try {
    if (toolName === 'Bash') return detectBashFileOps(toolInput.command).map((op) => op.path);
    if (toolName === 'Read') return [toolInput.file_path, toolInput.path];
    if (toolName === 'Grep') return [toolInput.path, toolInput.glob];
    if (toolName === 'Glob') return [toolInput.path, toolInput.pattern];
    return [];
  } catch {
    return null;
  }
}

// Bash patterns that bypass file tools
const BASH_READ_PATTERNS = [
  /\bcat\s+["']?([^\s|>"']+)/,
  /\bhead\s+(?:-[n0-9]+\s+)?["']?([^\s|>"']+)/,
  /\btail\s+(?:-[n0-9f]+\s+)?["']?([^\s|>"']+)/,
  /\bless\s+["']?([^\s|>"']+)/,
  /\bmore\s+["']?([^\s|>"']+)/,
];

const BASH_EDIT_PATTERNS = [
  /\bsed\s+(?:-[ie]+\s+)?['"]?[^'"]+['"]?\s+["']?([^\s|>"']+)/,
  /\bawk\s+.*\s+["']?([^\s|>"']+)/,
];

const BASH_WRITE_PATTERNS = [
  /\becho\s+.*>\s*["']?([^\s"']+)/,
  /\btee\s+(?:-a\s+)?["']?([^\s|>"']+)/,
  />\s*["']?([^\s"']+)/,
];

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    // backlog.fix.child-read-gating-parity: a project with no read-policy.yaml (every child) blocks,
    // as the shell does. runtime_paths equals redirect-read-to-agent.mjs's absent-policy default list,
    // so this gate never refuses a runtime read the redirect admits.
    return {
      provenance_enforcement: {
        enabled: true,
        mode: 'block',
        runtime_paths: [
          '.routekit/*.yaml',
          '.routekit/hooks/*',
          'package.json',
          'tsconfig.json',
          'CLAUDE.md',
          '.rks/*.yaml',
          '.rks/runs/*',
          '.rks/session/*',
          '.rks/prompts/*',
          '.rks/project.json',
          '.rks/rag/config.json',
          '.claude/*',
        ],
        strict_rag_paths: ['/notes/', '/docs/']
      }
    };
  }
  return yaml.load(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function emitTelemetry(event) {
  try {
    fs.mkdirSync(TELEMETRY_DIR, { recursive: true });
    const logPath = path.join(TELEMETRY_DIR, 'provenance-blocks.log');
    fs.appendFileSync(logPath, JSON.stringify(redactValueSecretsOnly({ ...event, ts: new Date().toISOString() })) + '\n');
  } catch (e) {
    // Best effort
  }
}

// backlog.fix.hook-secret-redaction-at-source: words are split on whitespace, quotes and shell
// redirection and control operators, so `Bearer "V"`, `Bearer < V` and `x;V` all yield the word V.
const SECRET_WORD_SPLIT = /[\s"'`<>|;&(){},]+/;

/**
 * Mask, in `text`, every word of `source` that does not survive redactValueSecretsOnly(source)
 * intact. A value the redactor recognises only in context (Authorization: Bearer V) is then masked
 * where it stands alone: a derived operand path, a recent-read entry, a command slice. Never throws:
 * a redactor failure, or a non-string input, masks the whole text as [REDACTED]. For a source with no
 * secret word the text is returned byte-identical.
 */
function hideSecretWords(text, source) {
  try {
    if (typeof text !== 'string' || typeof source !== 'string') return '[REDACTED]';
    const redacted = redactValueSecretsOnly(source);
    if (typeof redacted !== 'string') return '[REDACTED]';
    if (redacted === source) return text;
    const kept = new Set(redacted.split(SECRET_WORD_SPLIT));
    const secret = [...new Set(source.split(SECRET_WORD_SPLIT))].filter((w) => w && !kept.has(w));
    if (!secret.length) return text;
    const escaped = secret.sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return text.replace(new RegExp(escaped.join('|'), 'g'), '[REDACTED]');
  } catch {
    return '[REDACTED]';
  }
}

/**
 * The command as it may be shown or logged: secret words masked over the FULL command first, then
 * cut to `max` characters, so a value straddling the cut is never left as an unrecognisable prefix.
 */
function shownCommand(command, max) {
  return hideSecretWords(redactSafe(command), command).slice(0, max);
}

/** redactValueSecretsOnly over a string, or [REDACTED] when it throws or returns a non-string. */
function redactSafe(s) {
  try {
    const out = redactValueSecretsOnly(s);
    return typeof out === 'string' ? out : '[REDACTED]';
  } catch {
    return '[REDACTED]';
  }
}

// The target logged and classified for a git read that names no file (a history listing such as
// git log --oneline, or a content read such as git show HEAD). It is not a path any rule allows.
const GIT_READ_TARGET = 'git-output:history';

// Global options git takes before the subcommand. Value options take the next word unless written
// with =. Any other option before the subcommand fails closed: the command is classified as a read.
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree']);
const GIT_GLOBAL_FLAG_OPTIONS = new Set(['--no-pager', '-p', '--paginate', '--no-optional-locks']);

// Solution 2a: forms whose output shows no history and no file text.
const GIT_BRANCH_NAME_FLAGS = new Set(['--list', '-l', '--show-current', '-a', '--all', '-r', '--remotes']);
const GIT_REV_PARSE_PATH_FLAGS = new Set([
  '--show-toplevel', '--git-dir', '--absolute-git-dir', '--git-common-dir', '--show-prefix',
  '--show-cdup', '--is-inside-work-tree', '--is-inside-git-dir', '--is-bare-repository',
  '--is-shallow-repository',
]);
// Solution 2b: write verbs, governed by other hooks. Their -p/-i/-v forms print hunks and are reads.
const GIT_WRITE_VERBS = new Set([
  'add', 'commit', 'push', 'pull', 'fetch', 'merge', 'rebase', 'checkout', 'switch', 'restore',
  'reset', 'rm', 'mv', 'revert', 'cherry-pick', 'init', 'clone',
]);
const GIT_STASH_WRITE_ACTIONS = new Set(['push', 'save', 'pop', 'apply', 'drop', 'clear']);
// Words that may stand before the command word of a segment without being it.
const SEGMENT_PREFIX_WORDS = new Set(['!', '{', 'then', 'do', 'else', 'if', 'elif', 'while', 'until', 'time', 'command', 'exec', 'builtin']);

/**
 * Split a command into segments at unquoted &&, ||, ;, |, & and newline. A & that belongs to a
 * redirection (2>&1, &>file) does not split. Returns null when the quoting is unbalanced.
 */
function splitSegments(command) {
  const segments = [];
  let cur = '';
  let quote = null;
  const push = () => { if (cur.trim()) segments.push(cur); cur = ''; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const next = command[i + 1];
    if (quote === "'") { cur += c; if (c === "'") quote = null; continue; }
    if (quote === '"') {
      cur += c;
      if (c === '\\' && next !== undefined) { cur += next; i++; } else if (c === '"') quote = null;
      continue;
    }
    if (c === '\\' && next !== undefined) { cur += c + next; i++; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if ((c === '&' && next === '&') || (c === '|' && next === '|')) { push(); i++; continue; }
    if (c === '&' && (cur.endsWith('>') || cur.endsWith('<') || next === '>')) { cur += c; continue; }
    if (c === ';' || c === '|' || c === '&' || c === '\n') { push(); continue; }
    cur += c;
  }
  if (quote) return null;
  push();
  return segments;
}

/**
 * The words of one segment, quotes removed, with every redirection operator and its target
 * dropped (git status > out.txt gives ['git', 'status']).
 */
function segmentWords(segment) {
  const words = [];
  let cur = '';
  let started = false;
  let quote = null;
  let dropNext = false;
  const end = () => {
    if (started) { if (dropNext) dropNext = false; else words.push(cur); }
    cur = ''; started = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote === "'") { if (c === "'") quote = null; else cur += c; continue; }
    if (quote === '"') {
      if (c === '\\' && i + 1 < segment.length) { cur += segment[++i]; } else if (c === '"') quote = null; else cur += c;
      continue;
    }
    if (c === '\\' && i + 1 < segment.length) { cur += segment[++i]; started = true; continue; }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (/\s/.test(c)) { end(); continue; }
    if (c === '<' || c === '>') {
      // A file-descriptor number written before the operator belongs to it.
      if (started && /^\d+$/.test(cur)) { cur = ''; started = false; } else end();
      while (i + 1 < segment.length && /[<>&|]/.test(segment[i + 1])) i++;
      // >&1 and >&- name a descriptor, not a file; anything else is the target word.
      dropNext = true;
      continue;
    }
    cur += c; started = true;
  }
  end();
  return words;
}

/** True when a short option cluster (-pv) or a long option names one of the letters or names. */
function hasOption(args, letters, longNames) {
  return args.some((a) => longNames.includes(a)
    || (/^-[A-Za-z]+$/.test(a) && [...a.slice(1)].some((ch) => letters.includes(ch))));
}

/** The path a git read names: <ref>:<path>, the first word after --, or blame/annotate's file. */
function gitReadPath(sub, args) {
  for (const a of args) {
    if (a.startsWith('-')) continue;
    const at = a.indexOf(':');
    if (at > 0 && at < a.length - 1) return a.slice(at + 1);
  }
  const dd = args.indexOf('--');
  if (dd !== -1 && args[dd + 1]) return args[dd + 1];
  if (sub === 'blame' || sub === 'annotate') {
    const operands = args.filter((a) => !a.startsWith('-'));
    if (operands.length) return operands[operands.length - 1];
  }
  return GIT_READ_TARGET;
}

/**
 * Classify the words after `git` (Solution 1-2). Returns null for the closed no-history and
 * write-verb sets, and a read target path for everything else: a read is the default.
 */
function classifyGitArgs(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const opt = args[i];
    const eq = opt.indexOf('=');
    const name = eq === -1 ? opt : opt.slice(0, eq);
    if (GIT_GLOBAL_FLAG_OPTIONS.has(opt)) { i++; continue; }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(name)) { i += eq === -1 ? 2 : 1; continue; }
    return GIT_READ_TARGET; // unrecognised global option: fail closed
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return GIT_READ_TARGET;
  if (sub === 'status') {
    return hasOption(rest, ['v'], ['--verbose']) ? GIT_READ_TARGET : null;
  }
  if (sub === 'branch') {
    return rest.every((a) => GIT_BRANCH_NAME_FLAGS.has(a)) ? null : GIT_READ_TARGET;
  }
  if (sub === 'rev-parse') {
    if (rest.length === 2 && rest[0] === '--abbrev-ref' && rest[1] === 'HEAD') return null;
    if (rest.length > 0 && rest.every((a) => GIT_REV_PARSE_PATH_FLAGS.has(a))) return null;
    return GIT_READ_TARGET;
  }
  const verbose = hasOption(rest, ['p', 'i', 'v'], ['--patch', '--interactive', '--verbose']);
  if (GIT_WRITE_VERBS.has(sub)) return verbose ? GIT_READ_TARGET : null;
  if (sub === 'stash') {
    if (verbose) return GIT_READ_TARGET;
    return rest.length === 0 || GIT_STASH_WRITE_ACTIONS.has(rest[0]) ? null : GIT_READ_TARGET;
  }
  return gitReadPath(sub, rest);
}

// A git token anywhere in a string: the fail-closed fallback when a string cannot be segmented or
// lies deeper than GIT_NEST_MAX_DEPTH nested quoted command strings.
const GIT_TOKEN_RE = /(^|[^A-Za-z0-9_.-])git([^A-Za-z0-9_.-]|$)/;
// How many nested quoted command strings gitOps re-parses before failing closed.
const GIT_NEST_MAX_DEPTH = 4;

/**
 * A git word: after one leading NAME= assignment prefix and then any leading run of $ ( < > { and
 * backtick are removed, what remains is exactly git or ends with /git. Substrings (gitlab,
 * .gitignore, digit, git-lfs) are not git words.
 * @see backlog.fix.read-provenance-git-wrapped-nested-invocation
 */
function isGitWord(word) {
  const rest = word.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, '').replace(/^[$(<>{`]+/, '');
  return rest === 'git' || rest.endsWith('/git');
}

/**
 * Read ops for the git invocations in a command (Solution 3a (i)).
 * 1. A segment whose command word is git is classified by classifyGitArgs, as before.
 * 2. Every other git word (after a wrapper, in a substitution, a path invocation, an operand) is
 *    one git-output:history read: no exemption applies and no path is derived from it.
 * 3. Every word holding whitespace (a quoted string after quote removal) is re-parsed as a command,
 *    to GIT_NEST_MAX_DEPTH nested strings; deeper, or unsegmentable, a git token fails closed.
 * @see backlog.fix.read-provenance-git-wrapped-nested-invocation
 */
function gitOps(command, depth = 0) {
  const failClosed = () => (GIT_TOKEN_RE.test(command)
    ? [{ operation: 'read', path: GIT_READ_TARGET }]
    : []);
  if (depth > GIT_NEST_MAX_DEPTH) return failClosed();
  const segments = splitSegments(command);
  // Cannot be segmented: a git token anywhere is one read, fail closed.
  if (segments === null) return failClosed();
  const ops = [];
  for (const segment of segments) {
    const words = segmentWords(segment.replace(/^[\s(]+/, ''));
    let k = 0;
    while (k < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]) || SEGMENT_PREFIX_WORDS.has(words[k]))) k++;
    const commandWordGit = words[k] === 'git';
    if (commandWordGit) {
      const target = classifyGitArgs(words.slice(k + 1));
      if (target !== null) ops.push({ operation: 'read', path: target });
    }
    // Git words are counted over the segment with < and > blanked, so a word segmentWords drops as
    // a redirection target (diff <(git show HEAD:a) b) is still seen. The command-word git of rule
    // 1 is the one git word not counted.
    const scanWords = segmentWords(segment.replace(/^[\s(]+/, '').replace(/[<>]/g, ' '));
    const gitWordCount = scanWords.filter(isGitWord).length - (commandWordGit ? 1 : 0);
    if (gitWordCount > 0) ops.push({ operation: 'read', path: GIT_READ_TARGET });
    for (const w of words) {
      if (/\s/.test(w)) ops.push(...gitOps(w, depth + 1));
    }
  }
  return ops;
}

/**
 * Detect file operations in a Bash command (Solution 3a). Returns every op, de-duplicated by
 * operation and path: one read per git segment outside the closed no-history and write-verb sets,
 * plus every match of every read, edit and write pattern. An empty array means no file operation.
 * Each op: { detected: true, operation: 'read'|'edit'|'write', path, command }.
 */
function detectBashFileOps(command) {
  if (!command) return [];
  const ops = [];
  const seen = new Set();
  // Redact first, truncate after (backlog.fix.hook-secret-redaction-at-source).
  const shown = shownCommand(command, 60);
  const add = (operation, p) => {
    const key = `${operation}\u0000${p}`;
    if (seen.has(key)) return;
    seen.add(key);
    ops.push({ detected: true, operation, path: p, command: shown });
  };

  // Git is not exempt by prefix: a git command that prints file text or history is a read, and a
  // git prefix never hides a chained read, edit or write.
  for (const op of gitOps(command)) add(op.operation, op.path);

  // Helper: check if extracted path looks like a real file (not a flag)
  function isFilePath(p) {
    if (!p) return false;
    // Not a flag (starts with -)
    if (p.startsWith('-')) return false;
    // Not a bare number
    if (/^\d+$/.test(p)) return false;
    // Has some file-like structure
    return /[a-zA-Z]/.test(p);
  }

  const groups = [['read', BASH_READ_PATTERNS], ['edit', BASH_EDIT_PATTERNS], ['write', BASH_WRITE_PATTERNS]];
  for (const [operation, patterns] of groups) {
    for (const pattern of patterns) {
      for (const match of command.matchAll(new RegExp(pattern.source, 'g'))) {
        if (match[1] && isFilePath(match[1])) add(operation, match[1]);
      }
    }
  }
  return ops;
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let hookData;
  try {
    hookData = JSON.parse(input);
    if (shouldStandAside({ payload: hookData })) process.exit(0);
  } catch {
    denyOnRuntimeError();
  }
  if (!hookData || typeof hookData !== 'object' || Array.isArray(hookData)) denyOnRuntimeError();

  const toolName = normalizeToolName(hookData.tool_name);
  // A tool this hook never judges is allowed before any step that can throw. Each such tool already
  // exited 0 below: secretCheckTargets names no target for it, and it then meets "Not a file operation tool".
  if (toolName !== 'Bash' && !FILE_TOOLS.includes(toolName)) process.exit(0);
  const toolInput = hookData.tool_input || {};

  // Secret-bearing paths are refused before the policy is loaded, so no policy setting
  // (provenance_enforcement disabled, warn mode, a runtime_paths entry), no classifier allow and no
  // outage fallthrough admits one. The path is not echoed or logged: a Bash operand may carry more
  // than a name. @see backlog.fix.read-hooks-refuse-secret-bearing-paths
  // The deny set is unchanged: a secretCheckTargets throw, or any target isSecretBearingPath refuses.
  // The reason is secret_bearing_path only when a target's name was observed to match a SECRET_* rule;
  // otherwise the check failed closed and says so (secret_check_failed_closed).
  const secretTargets = secretCheckTargets(toolName, toolInput);
  const secretReasons = secretTargets === null
    ? ['secret_check_failed_closed']
    : secretTargets.map((t) => secretRefusalReason(t, PROJECT_DIR));
  const secretReason = secretReasons.includes('secret_bearing_path') ? 'secret_bearing_path'
    : secretReasons.includes('secret_check_failed_closed') ? 'secret_check_failed_closed' : null;
  if (secretReason !== null) {
    emitTelemetry({ tool: toolName, allowed: false, reason: secretReason });
    process.stderr.write(secretReason === 'secret_bearing_path' ? SECRET_PATH_DENY_MESSAGE : SECRET_CHECK_FAILED_CLOSED_MESSAGE);
    process.exit(2);
  }

  // No environment escape hatch: a running hook is on. Off-rail is rks_guardrails_off, which
  // relocates this hook (backlog.fix.hooks-guardrails-env-off-switch-removed).

  const config = loadConfig();
  if (!config.provenance_enforcement?.enabled) {
    process.exit(0);
  }

  // Handle Bash commands that bypass file tools: every op is classified, logged and recorded on its
  // own, and the command is blocked when any op is not allowed (Solution 3b-3c).
  if (toolName === 'Bash') {
    const ops = detectBashFileOps(toolInput.command);
    if (!ops.length) {
      process.exit(0); // Not a file operation bash command
    }
    // backlog.fix.hook-secret-redaction-at-source: every command-derived string this branch logs,
    // records or prints is masked with the secret words of the FULL command. Classification and the
    // block decision still use the raw op path, so no allow/block outcome changes.
    const fullCommand = toolInput.command;
    const mask = (s) => hideSecretWords(String(s), fullCommand);
    const maskReads = (reads) => reads.map((r) => ({ ...r, path: mask(r.path) }));
    const decisions = [];
    let recentReads = [];
    for (const op of ops) {
      const opTool = `Bash(${op.operation})`;
      const result = classifyReadIntent({
        targetPath: op.path,
        toolName: opTool,
        toolInput,
        config: config.provenance_enforcement,
        sessionId: hookData.session_id,
      });
      const shownPath = mask(op.path);
      recordRead(shownPath, result.reason);
      recentReads = maskReads(getRecentReads ? getRecentReads(5) : []);
      emitTelemetry({
        tool: opTool,
        originalTool: toolName,
        path: shownPath,
        allowed: result.allowed,
        reason: result.reason,
        confidence: result.confidence,
        explorationScore: result.metadata?.explorationScore || 0,
        bashCommand: op.command,
        recentContext: recentReads.map(r => ({ path: r.path, reason: r.reason }))
      });
      decisions.push({ op, opTool, result, shownPath });
    }
    const blocked = decisions.filter((d) => !d.result.allowed);
    if (!blocked.length) {
      process.exit(0);
    }
    // Outage fallthrough only when every blocked op is a read: one blocked edit or write anywhere
    // in the command disables it.
    if (blocked.every((d) => d.op.operation === 'read')) {
      const outage = isResearchAgentOutage(PROJECT_DIR);
      if (outage) {
        for (const d of blocked) {
          emitOutageFallthrough({ blockedTool: d.opTool, targetPath: d.shownPath, category: outage.category, projectDir: PROJECT_DIR });
        }
        process.exit(0);
      }
    }
    // The whole message is masked once more: no line of it carries a secret word of the command.
    const message = mask(blocked
      .map((d) => formatBlockMessage(d.result, d.shownPath, d.opTool, d.op, recentReads))
      .join(''));
    if (config.provenance_enforcement.mode === 'block') {
      process.stderr.write(message);
      process.exit(2);
    }
    process.stderr.write(`\n⚠️  [WARN] ${message.replace(/⛔/g, '⚠️')}`);
    process.exit(0);
  }

  let targetPath = null;
  const bashFileOp = null;
  const effectiveTool = toolName;

  if (FILE_TOOLS.includes(toolName)) {
    targetPath = toolInput.file_path || toolInput.path || toolInput.pattern || toolInput.notebook_path;
  } else {
    process.exit(0); // Not a file operation tool
  }

  if (!targetPath) {
    process.exit(0);
  }

  // Classify the read intent.
  //
  // session_id comes from the PreToolUse stdin envelope and is what scopes the
  // harness-session-output allowance to THIS session. Passing it through is not
  // optional: without it that rule fails closed and an agent still cannot read
  // its own overflowed tool output.
  const result = classifyReadIntent({
    targetPath,
    toolName: effectiveTool,
    toolInput,
    config: config.provenance_enforcement,
    sessionId: hookData.session_id,
  });

  // Record for history
  recordRead(targetPath, result.reason);

  // Get recent context for block message
  const recentReads = getRecentReads ? getRecentReads(5) : [];

  // Emit telemetry with full context
  emitTelemetry({
    tool: effectiveTool,
    originalTool: toolName,
    path: targetPath,
    allowed: result.allowed,
    reason: result.reason,
    confidence: result.confidence,
    explorationScore: result.metadata?.explorationScore || 0,
    bashCommand: bashFileOp?.command || null,
    recentContext: recentReads.map(r => ({ path: r.path, reason: r.reason }))
  });

  if (result.allowed) {
    process.exit(0);
  }

  // Research-Agent outage fallthrough (fail-closed) — READ intents ONLY. Edit/Write/NotebookEdit
  // and bash edit/write ops NEVER fall through: writes stay blocked even during an outage. A fresh
  // infra breadcrumb permits an otherwise-unprovenance'd READ for diagnosis. Sits after the
  // provenance decision, immediately before the block.
  const isReadIntent = toolName === 'Read' || toolName === 'Glob' || toolName === 'Grep'
    || (bashFileOp && bashFileOp.operation === 'read');
  if (isReadIntent) {
    const outage = isResearchAgentOutage(PROJECT_DIR);
    if (outage) {
      emitOutageFallthrough({ blockedTool: effectiveTool, targetPath, category: outage.category, projectDir: PROJECT_DIR });
      process.exit(0);
    }
  }

  // Block or warn based on mode
  const mode = config.provenance_enforcement.mode;
  const message = formatBlockMessage(result, targetPath, effectiveTool, bashFileOp, recentReads);

  if (mode === 'block') {
    process.stderr.write(message);
    process.exit(2);
  } else {
    // Warn mode - log but allow
    process.stderr.write(`\n⚠️  [WARN] ${message.replace(/⛔/g, '⚠️')}`);
    process.exit(0);
  }
}

function formatBlockMessage(result, targetPath, tool, bashFileOp, recentReads) {
  const lines = [
    '',
    `⛔ File operation blocked: ${result.reason}`,
    `   Tool: ${tool}`,
    `   Path: ${targetPath}`,
    `   Confidence: ${(result.confidence * 100).toFixed(0)}%`,
    ''
  ];

  if (bashFileOp) {
    lines.push(`   🔍 Detected bash bypass: ${bashFileOp.command}...`);
    lines.push(`   → Use the proper ${bashFileOp.operation === 'read' ? 'Read' : bashFileOp.operation === 'edit' ? 'Edit' : 'Write'} tool with RAG provenance`);
    lines.push('');
  }

  if (result.suggestion) {
    lines.push(`   💡 ${result.suggestion}`);
    lines.push('');
  }

  // Show recent context that led to this block
  if (recentReads && recentReads.length > 0) {
    lines.push('   📋 Recent file operations (context):');
    for (const r of recentReads.slice(-3)) {
      lines.push(`      • ${r.reason}: ${r.path}`);
    }
    lines.push('');
  }

  lines.push('   ✅ Legitimate patterns:');
  lines.push('   • RAG query returns path → then read/edit that file');
  lines.push('   • User explicitly mentions path → read/edit that file');
  lines.push('   • Plan step targets file → read before editing');
  lines.push('');
  lines.push('   📊 This block is logged for workflow optimization.');
  lines.push('      If this operation should be supported, the pattern will be analyzed.');
  lines.push('');

  return lines.join('\n');
}

// A runtime error denies: exit 2, empty stdout and this fixed text, never the thrown error or stdin.
// @see backlog.fix.read-tier-guard-hooks-fail-closed-on-runtime-error
function denyOnRuntimeError() {
  process.stderr.write('\nenforce-read-provenance: tool call denied fail-closed because the hook hit a runtime error.\n\n');
  process.exit(2);
}

main().catch(() => denyOnRuntimeError());
