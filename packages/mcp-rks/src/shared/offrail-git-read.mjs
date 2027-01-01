/**
 * backlog.feat.offrail-git-read-rail — governed git reads for an off-rail session.
 *
 * While guardrails are off, block-git-during-off-rail.mjs refuses direct git in Bash
 * (backlog.fix.offrail-git-unseen-environment-fail-closed). This module is the rail for the reads
 * off-rail work needs: the full working-tree patch with blob ids (diff) and a file's bytes at a
 * commit (show). Git runs here, in the server, with execFileSync (no shell), from a fixed binary
 * path, in an environment built from nothing, with system and global config off, and it refuses
 * (fail closed) when the repository's own config names a program. Untracked files are staged into
 * a temporary index with a temporary object directory, so the real index and object store are
 * never written. Output goes only to a NEW file inside a scratchpad directory under the OS temp dir.
 * HOME is never the shared temp dir: each read gets its own new 0700 HOME (createPrivateHome), with
 * XDG_CONFIG_HOME, XDG_CACHE_HOME and XDG_DATA_HOME inside it, removed on every return path, so a
 * dotfile planted in /tmp (.config/git/attributes, .config/git/ignore) is never read.
 *
 * Content (patch text, blob bytes) goes ONLY to that 0600 file; every returned object is metadata.
 * Secret masking is deliberately NOT applied to the file: the user reviews the patch and applies it,
 * and afterBlob/bytes/sha256 must be computed over the real bytes. Secret env files are closed at the
 * source instead: show refuses a secret path, and diff refuses the whole action when any changed path
 * is one (refuse, not exclude, so no change is hidden from review).
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkLease as defaultCheckLease } from "./project-lease.mjs";

/** Content cap. Tests may override it through deps.outputCapBytes; no caller can (no schema property). */
export const OUTPUT_CAP_BYTES = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;
/**
 * Buffer for metadata calls (rev-parse, name lists, raw listing): independent of the content cap and
 * far smaller than it, so a repository with a huge number of changed paths refuses with too_large
 * instead of allocating a content-sized buffer. offRailDiff accepts deps.metaMaxBufferBytes (tests only).
 */
export const META_MAX_BUFFER = 16 * 1024 * 1024;
/** The child-process error codes a maxBuffer overflow is reported under; either maps to too_large. */
export const MAX_BUFFER_ERROR_CODES = Object.freeze(["ENOBUFS", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]);
export const GIT_CANDIDATES = Object.freeze(["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"]);

/** Same patterns as GIT_PROGRAM_CONFIG_KEYS in packages/hooks/write/redirect-bash-to-governor.mjs. */
export const PROGRAM_CONFIG_KEYS = Object.freeze([
  /^diff\.external$/,
  /^diff\..+\.command$/,
  /^diff\..+\.textconv$/,
  /^filter\..+\.(clean|process|smudge)$/,
  /^core\.pager$/,
  /^pager\./,
  /^log\.showsignature$/,
  /^gpg\.program$/,
  /^gpg\..+\.program$/,
  /^submodule\./,
]);

/** On every git call except the config read. The last four match backlog.feat.server-git-hardened-runner. */
export const GIT_OVERRIDES = Object.freeze([
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.quotePath=false",
  "-c", "credential.helper=",
  "-c", "protocol.ext.allow=never",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
]);

/** On every diff call. */
const DIFF_SAFETY = Object.freeze(["--no-ext-diff", "--no-textconv", "--no-color"]);

export class OffRailGitReadError extends Error {
  constructor(reason, message, extra = {}) {
    super(message);
    this.reason = reason;
    Object.assign(this, extra);
  }
}

/** Name prefix of the private per-read HOME directory under the OS temp dir. */
export const PRIVATE_HOME_PREFIX = "rks-offrail-git-home-";

/**
 * A private HOME: a NEW, empty directory under the OS temp dir, mode 0700, so no other local user
 * can plant a dotfile in it. The caller removes it with removePrivateHome on every return path.
 * backlog.feat.offrail-command-rail imports this pair for its per-run HOME (one copy of the rule).
 */
export function createPrivateHome(prefix = PRIVATE_HOME_PREFIX) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(home, 0o700);
  return home;
}

export function removePrivateHome(home) {
  if (typeof home === "string" && home) fs.rmSync(home, { recursive: true, force: true });
}

/** The XDG base directories, all inside the private HOME. */
export function privateHomeXdg(home) {
  return {
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
  };
}

function withPrivateHome(fn) {
  const home = createPrivateHome();
  try {
    return fn(home);
  } finally {
    removePrivateHome(home);
  }
}

/** The only keys a caller may add to the fixed environment: the temporary-index keys of action diff. */
const EXTRA_ENV_KEYS = Object.freeze(["GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]);

/**
 * The whole environment of every git call. Nothing is inherited; HOME is the read's private HOME.
 * extra may add only EXTRA_ENV_KEYS; any other key (HOME, XDG_*, GIT_CONFIG_*, PATH, ...) refuses,
 * so no caller or dependant can override a fixed key and undo the private HOME.
 */
export function fixedGitEnv(home, extra = {}) {
  if (typeof home !== "string" || !path.isAbsolute(home)) {
    throw new OffRailGitReadError("private_home_required", "fixedGitEnv needs the absolute path of a private HOME (createPrivateHome); nothing was run.");
  }
  const added = Object.keys(extra ?? {});
  const refused = added.filter((k) => !EXTRA_ENV_KEYS.includes(k));
  if (refused.length) {
    throw new OffRailGitReadError("env_key_not_allowed", `fixedGitEnv accepts only ${EXTRA_ENV_KEYS.join(", ")} as extra keys; refused: ${refused.join(", ")}. Nothing was run.`, { keys: refused });
  }
  const env = {
    HOME: home,
    ...privateHomeXdg(home),
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  for (const k of added) env[k] = extra[k];
  return env;
}

export function resolveGitBinary(exists = fs.existsSync) {
  const found = GIT_CANDIDATES.find((p) => exists(p));
  if (!found) throw new OffRailGitReadError("git_unavailable", `No git binary at a fixed path (${GIT_CANDIDATES.join(", ")}); nothing was run.`);
  return found;
}

/**
 * The only part of a failed git call a refusal may carry: its exit status, the signal that ended it and
 * its code (an upper-case identifier such as ENOBUFS or ETIMEDOUT), as Node's child-process error reports
 * them. git's stderr and the error's message are never read here: they are free text from git (config values,
 * absolute paths) that no refusal was written to show, and a refusal reaches the rks_offrail_git_read
 * caller verbatim. All three reads sit in one try, because a getter on a thrown object may itself throw.
 */
export function describeGitFailure(err) {
  let status = null;
  let signal = "";
  let code = "";
  if (typeof err === "object" && err !== null) {
    try {
      status = Number.isInteger(err.status) ? err.status : null;
      signal = typeof err.signal === "string" ? err.signal : "";
      code = typeof err.code === "string" ? err.code : "";
    } catch {
      status = null;
      signal = "";
      code = "";
    }
  }
  const parts = [];
  if (status !== null) parts.push(`exit status ${status}`);
  if (/^SIG[A-Z0-9]{1,16}$/.test(signal)) parts.push(`signal ${signal}`);
  if (/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) parts.push(code);
  return parts.length ? parts.join(", ") : "unknown";
}

/**
 * The closed set of git failure causes a refusal may name, in match order (first match wins). Each entry
 * is a failure the module's git calls can report: any call run outside a repository or in one git refuses
 * for its owner (not_a_repository, dubious_ownership), any call over an unparseable repository config
 * (bad_config), rev-parse --verify of a rev or a <commit>:<path> that does not resolve (path_not_in_rev,
 * needed_single_revision), diff and read-tree of a base that is not a revision (unknown_revision,
 * ambiguous_argument, bad_revision), and read-tree or cat-file of a missing object (bad_object). Patterns
 * cover the phrasings of more than one git version where they differ; a phrasing none covers reports
 * unrecognised, never the text.
 */
export const GIT_FAILURE_CAUSES = Object.freeze([
  Object.freeze({ code: "dubious_ownership", pattern: /detected dubious ownership|unsafe repository/i }),
  Object.freeze({ code: "not_a_repository", pattern: /not a git repository/i }),
  Object.freeze({ code: "bad_config", pattern: /bad config (?:line|variable)|bad (?:numeric|boolean) config value/i }),
  Object.freeze({ code: "path_not_in_rev", pattern: /path '[^']*' (?:does not exist in|exists on disk, but not in) '/i }),
  Object.freeze({ code: "unknown_revision", pattern: /unknown revision/i }),
  Object.freeze({ code: "ambiguous_argument", pattern: /ambiguous argument/i }),
  Object.freeze({ code: "bad_revision", pattern: /bad revision/i }),
  Object.freeze({ code: "needed_single_revision", pattern: /needed a single revision/i }),
  Object.freeze({ code: "bad_object", pattern: /bad object|not a valid object name|invalid object name|failed to unpack tree object/i }),
]);

/** The code for a failure no GIT_FAILURE_CAUSES pattern matches, or whose stderr cannot be read. */
export const GIT_FAILURE_UNRECOGNISED = "unrecognised";

/** Every code a refusal's gitCause can hold: the closed set, unrecognised last. */
export const GIT_FAILURE_CAUSE_CODES = Object.freeze([...GIT_FAILURE_CAUSES.map((c) => c.code), GIT_FAILURE_UNRECOGNISED]);

/** How much of stderr is matched. git's failure lines are short; the bound keeps matching cheap on a 16 MiB stderr. */
export const GIT_FAILURE_SCAN_CHARS = 8 * 1024;

/**
 * One code from GIT_FAILURE_CAUSE_CODES for a failed git call, decided here from git's stderr. Only the
 * code leaves this function: the matched text and the rest of stderr are never returned, and the error's
 * message is never read. The stderr read sits in a try, because a getter on a thrown object may throw.
 */
export function classifyGitFailure(err) {
  let text = "";
  if (typeof err === "object" && err !== null) {
    try {
      const stderr = err.stderr;
      if (typeof stderr === "string") text = stderr.slice(0, GIT_FAILURE_SCAN_CHARS);
      else if (Buffer.isBuffer(stderr)) text = stderr.subarray(0, GIT_FAILURE_SCAN_CHARS).toString("utf8");
    } catch {
      text = "";
    }
  }
  if (!text) return GIT_FAILURE_UNRECOGNISED;
  for (const { code, pattern } of GIT_FAILURE_CAUSES) {
    if (pattern.test(text)) return code;
  }
  return GIT_FAILURE_UNRECOGNISED;
}

/** too_large for a maxBuffer overflow under either code Node reports it with; git_failed otherwise. */
export function gitFailureReason(err) {
  return MAX_BUFFER_ERROR_CODES.includes(err?.code) ? "too_large" : "git_failed";
}

function runGit(projectRoot, args, { home, env = {}, encoding = "buffer", maxBuffer = META_MAX_BUFFER } = {}) {
  const git = resolveGitBinary();
  const childEnv = fixedGitEnv(home, env);
  try {
    return execFileSync(git, [...GIT_OVERRIDES, ...args], {
      cwd: projectRoot,
      env: childEnv,
      encoding,
      maxBuffer,
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const reason = gitFailureReason(err);
    // Named by exit status, signal and code, plus one cause code from the closed set GIT_FAILURE_CAUSES;
    // never git's stderr or the error's message.
    const gitCause = classifyGitFailure(err);
    throw new OffRailGitReadError(reason, `git ${args[0]} failed: ${describeGitFailure(err)}; cause ${gitCause}`, { gitCause });
  }
}

/** True when the config entry (lowercased key, raw value) can make git run a program. */
export function isProgramConfigEntry(key, value) {
  if (key === "core.fsmonitor") return String(value).trim().toLowerCase() !== "false";
  return PROGRAM_CONFIG_KEYS.some((re) => re.test(key));
}

/**
 * Refuse when the repository's own config (local, worktree, includes followed) names a program.
 * With no home, it creates and removes its own private HOME (never the shared temp dir).
 */
export function assertNoProgramConfig(projectRoot, home = null, { maxBuffer } = {}) {
  if (!home) return withPrivateHome((h) => assertNoProgramConfig(projectRoot, h, { maxBuffer }));
  // Read WITHOUT the -c overrides, so a repository core.fsmonitor is seen rather than masked.
  const git = resolveGitBinary();
  const childEnv = fixedGitEnv(home);
  let out;
  try {
    out = execFileSync(git, ["--no-pager", "config", "--list", "--includes", "-z"], {
      cwd: projectRoot, env: childEnv, encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
      // Passed only when a caller (a test) supplies one, so the production config read is unchanged.
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
    });
  } catch (err) {
    // The only git call outside runGit: an overflow refuses too_large here too, anything else git_failed.
    // Named by exit status, signal, code and a cause code only: execFileSync's error message carries git's stderr.
    const gitCause = classifyGitFailure(err);
    throw new OffRailGitReadError(gitFailureReason(err), `git config could not be read: ${describeGitFailure(err)}; cause ${gitCause}`, { gitCause });
  }
  const keys = [];
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    const nl = entry.indexOf("\n");
    const key = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    const value = nl === -1 ? "" : entry.slice(nl + 1);
    if (isProgramConfigEntry(key, value)) keys.push(key);
  }
  if (keys.length) {
    throw new OffRailGitReadError("program_config_present", `The repository config sets program-running keys (${keys.join(", ")}); nothing was run.`, { keys });
  }
}

/** An off-rail session must be open. getActiveSession comes from guardrails-audit.mjs; none injected refuses. */
export function assertActiveSession(getActiveSession) {
  let session = null;
  try {
    session = typeof getActiveSession === "function" ? getActiveSession() : null;
  } catch {
    session = null;
  }
  if (!session) {
    throw new OffRailGitReadError("no_active_offrail_session", "No off-rail session is active. rks_offrail_git_read reads only while guardrails are off (after rks_guardrails_off).");
  }
}

export function assertOffRailOwner({ token, leaseRoot }, checkLease = defaultCheckLease) {
  let lease = null;
  try {
    lease = token ? checkLease({ projectRoot: leaseRoot, token }) : null;
  } catch {
    lease = null;
  }
  if (!lease || lease.status !== "held" || lease.offRail !== true) {
    throw new OffRailGitReadError("not_off_rail_owner", "This governor token does not hold the project lease off-rail. Only the session that called rks_guardrails_off may use rks_offrail_git_read.");
  }
}

function within(p, dir) {
  return p === dir || p.startsWith(dir + path.sep);
}

/** A new file inside a `scratchpad` directory under the OS temp dir, outside the project. */
export function resolveScratchpadOutput(outputPath, projectRoot) {
  const bad = (m) => new OffRailGitReadError("invalid_output_path", m);
  if (typeof outputPath !== "string" || !path.isAbsolute(outputPath)) throw bad("outputPath must be an absolute path.");
  const base = path.basename(outputPath);
  if (!base || base === "." || base === "..") throw bad("outputPath must name a file.");
  let parent;
  try {
    parent = fs.realpathSync(path.dirname(outputPath));
  } catch {
    throw bad("The parent directory of outputPath does not exist.");
  }
  let tmpRoot;
  try {
    tmpRoot = fs.realpathSync(os.tmpdir());
  } catch {
    throw bad("The OS temporary directory could not be resolved; nothing was written.");
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(projectRoot);
  } catch {
    throw bad("The project root could not be resolved; nothing was written.");
  }
  if (!within(parent, tmpRoot)) throw bad("outputPath must be inside the OS temporary directory.");
  if (within(parent, realRoot)) throw bad("outputPath must be outside the project.");
  if (!parent.split(path.sep).includes("scratchpad")) throw bad("outputPath must be inside a scratchpad directory.");
  return path.join(parent, base);
}

/** Exclusive create that never follows a symlink at the final component (O_NOFOLLOW where defined). */
const NEW_FILE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * The only part of a thrown value a write_failed message may carry: its class name, read only from an
 * object and kept only when it is 1 to 64 ASCII letters (otherwise unknown), and its code when that is
 * an upper-case identifier. The error's message is never read: a Node fs error message holds syscall
 * text and paths that no refusal was written to show, and write_failed reaches the callers of both
 * rks_offrail_git_read and rks_offrail_run. Both reads sit in one try, because a getter on a thrown
 * object may itself throw.
 */
export function describeWriteError(err) {
  let name = "";
  let codeValue = "";
  if (typeof err === "object" && err !== null) {
    try {
      name = typeof err.constructor?.name === "string" ? err.constructor.name : "";
      codeValue = typeof err.code === "string" ? err.code : "";
    } catch {
      name = "";
      codeValue = "";
    }
  }
  const className = /^[A-Za-z]{1,64}$/.test(name) ? name : "unknown";
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(codeValue) ? `${className} (${codeValue})` : className;
}

/**
 * Write bytes to a NEW 0600 file at target. target's directory must be the real parent that
 * resolveScratchpadOutput validated, so it is re-resolved immediately before the open: a parent
 * removed, or swapped for a symlink, since validation refuses invalid_output_path and nothing is written.
 */
export function writeNew(target, bytes) {
  const parent = path.dirname(target);
  let current;
  try {
    current = fs.realpathSync(parent);
  } catch {
    throw new OffRailGitReadError("invalid_output_path", `The parent directory of ${target} no longer exists; nothing was written.`);
  }
  if (current !== parent) {
    throw new OffRailGitReadError("invalid_output_path", `The parent directory of ${target} is not the validated real directory; nothing was written.`);
  }
  let fd;
  try {
    fd = fs.openSync(target, NEW_FILE_FLAGS, 0o600);
  } catch (err) {
    if (err?.code === "EEXIST") throw new OffRailGitReadError("output_exists", `${target} already exists; nothing was overwritten.`);
    throw new OffRailGitReadError("write_failed", `Could not write ${target}: ${describeWriteError(err)}`);
  }
  let writeError = null;
  try {
    fs.writeFileSync(fd, bytes);
  } catch (err) {
    writeError = err;
  }
  // The close is observed, never allowed to escape: a throw here would skip the cleanup below and
  // leave the file behind. A close that fails after a good write also fails the write, because the
  // bytes on disk are then not known to be complete.
  let closeFailed = false;
  let closeError = null;
  try {
    fs.closeSync(fd);
  } catch (err) {
    closeFailed = true;
    closeError = err;
  }
  // The close failure is named by its upper-case error code only, never by its message: this
  // message is relayed to rks_offrail_git_read and rks_offrail_run callers, and a Node error message
  // can carry paths and system detail. The code is read only from an object error, the read is
  // guarded, and only a short upper-case code is kept; anything else is named unknown.
  let closeCode = "unknown";
  if (closeFailed && closeError !== null && typeof closeError === "object") {
    try {
      const code = closeError.code;
      if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) closeCode = code;
    } catch {
      closeCode = "unknown";
    }
  }
  if (writeError || closeFailed) {
    // The exclusive create above made this file, so it is this call's to remove. The message says
    // whether the removal worked: a file left behind makes a retry with the same outputPath refuse
    // output_exists, so the caller is told the file is there and why it could not be removed.
    const cause = writeError
      ? `Could not write ${target}: ${describeWriteError(writeError)}${closeFailed ? `; closing it also failed (${closeCode})` : ""}`
      : `Could not close ${target} after writing it (${closeCode})`;
    let cleanup;
    try {
      fs.unlinkSync(target);
      cleanup = `the partial file at ${target} was removed.`;
    } catch (unlinkErr) {
      cleanup = `the partial file at ${target} could not be removed: ${describeWriteError(unlinkErr)}`;
    }
    throw new OffRailGitReadError("write_failed", `${cause}; ${cleanup}`);
  }
}

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const nullIfZero = (id) => (/^0+$/.test(id) ? null : id);

/** Parse `git diff --raw -z --no-abbrev` output into { path, status, beforeBlob, afterBlob }. */
export function parseRawZ(raw) {
  const parts = raw.split("\0");
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    if (!meta.startsWith(":")) continue;
    const [, , before, after, status] = meta.slice(1).split(" ");
    files.push({ path: parts[i + 1], status, beforeBlob: nullIfZero(before), afterBlob: nullIfZero(after) });
  }
  return files;
}

/**
 * The secret-path rule shared by show and diff: basename .env or starting with .env., compared
 * case-insensitively, so .ENV or .Env.local (the same file on a case-insensitive filesystem) is secret too.
 */
export function isSecretPath(relPath) {
  const name = path.posix.basename(String(relPath).split(path.win32.sep).join("/")).toLowerCase();
  return name === ".env" || name.startsWith(".env.");
}

function assertNoSecretPaths(paths) {
  const hits = [...new Set(paths.filter(isSecretPath))].sort();
  if (hits.length) {
    throw new OffRailGitReadError("secret_path", `Changed secret env files (${hits.join(", ")}) would be written into the patch; nothing was written.`, { paths: hits });
  }
}

/** Changed paths, name-only, before anything is staged: tracked vs base, plus untracked non-ignored. */
function listChangedPaths(projectRoot, base, home, meta = META_MAX_BUFFER) {
  const tracked = runGit(projectRoot, ["diff", base, "--name-only", "-z", "--no-renames", ...DIFF_SAFETY], { home, encoding: "utf8", maxBuffer: meta });
  const untracked = runGit(projectRoot, ["ls-files", "-z", "--others", "--exclude-standard"], { home, encoding: "utf8", maxBuffer: meta });
  return [...tracked.split("\0"), ...untracked.split("\0")].filter(Boolean);
}

export function offRailDiff(projectRoot, { outputPath }, deps = {}) {
  const cap = deps.outputCapBytes ?? OUTPUT_CAP_BYTES;
  const meta = deps.metaMaxBufferBytes ?? META_MAX_BUFFER;
  const target = resolveScratchpadOutput(outputPath, projectRoot);
  // One private HOME for every git call of this read; removed on every return path.
  return withPrivateHome((home) => {
    assertNoProgramConfig(projectRoot, home);
    const base = runGit(projectRoot, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], { home, encoding: "utf8" }).trim();
    assertNoSecretPaths(listChangedPaths(projectRoot, base, home, meta));
    const objects = runGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], { home, encoding: "utf8" }).trim();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-offrail-diff-"));
    try {
      const env = {
        GIT_INDEX_FILE: path.join(tmpDir, "index"),
        GIT_OBJECT_DIRECTORY: path.join(tmpDir, "objects"),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
      };
      fs.mkdirSync(env.GIT_OBJECT_DIRECTORY);
      runGit(projectRoot, ["read-tree", base], { home, env });
      runGit(projectRoot, ["add", "-A", "--", "."], { home, env });
      const raw = runGit(projectRoot, ["diff", "--cached", base, "--raw", "-z", "--no-renames", "--no-abbrev", ...DIFF_SAFETY], { home, env, encoding: "utf8", maxBuffer: meta });
      const files = parseRawZ(raw);
      assertNoSecretPaths(files.map((f) => f.path));
      const patch = runGit(projectRoot, ["diff", "--cached", base, "--binary", "--full-index", "--no-renames", ...DIFF_SAFETY], { home, env, maxBuffer: cap + 1 });
      if (patch.length > cap) throw new OffRailGitReadError("too_large", `The patch exceeds ${cap} bytes; nothing was written.`);
      writeNew(target, patch);
      return { ok: true, action: "diff", outputPath: target, base, bytes: patch.length, sha256: sha256(patch), files };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

const REV_RE = /^(?:[0-9a-f]{7,64}|[A-Za-z0-9][A-Za-z0-9._/-]*)$/;

/**
 * True when s holds a C0 control character (U+0000 to U+001F), DEL (U+007F), a C1 control character
 * (U+0080 to U+009F) or a lone UTF-16 surrogate: a high surrogate not followed by a low one, or a low
 * surrogate not preceded by a high one. A lone surrogate has no UTF-8 form, so the path git would
 * receive is not the path that was checked. A valid surrogate pair is accepted.
 */
function hasControlChar(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

export function offRailShow(projectRoot, { rev, path: relPath, outputPath }, deps = {}) {
  const cap = deps.outputCapBytes ?? OUTPUT_CAP_BYTES;
  if (typeof rev !== "string" || rev.startsWith("-") || rev.includes("..") || !REV_RE.test(rev)) {
    throw new OffRailGitReadError("invalid_rev", "rev must be a commit id or a plain ref name.");
  }
  if (typeof relPath !== "string" || !relPath || relPath.startsWith("-") || path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes("..")) {
    throw new OffRailGitReadError("invalid_path", "path must be a repo-relative path with no '..' segment.");
  }
  if (isSecretPath(relPath)) throw new OffRailGitReadError("secret_path", "Secret env files are not read.", { paths: [relPath] });
  // The path is joined into the revision expression <commit>:<path>; a control character (a newline
  // included) or a leading ':' never reaches it. Checked after the secret rule, so a secret path keeps
  // its secret_path refusal, and before resolveScratchpadOutput and any git call.
  if (hasControlChar(relPath) || relPath.startsWith(":")) {
    throw new OffRailGitReadError("invalid_path", "path must not contain a control character or begin with ':'.");
  }
  const target = resolveScratchpadOutput(outputPath, projectRoot);
  // One private HOME for every git call of this read; removed on every return path.
  return withPrivateHome((home) => {
    assertNoProgramConfig(projectRoot, home);
    const commit = runGit(projectRoot, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`], { home, encoding: "utf8" }).trim();
    const blob = runGit(projectRoot, ["rev-parse", "--verify", "--end-of-options", `${commit}:${relPath}`], { home, encoding: "utf8" }).trim();
    const bytes = runGit(projectRoot, ["cat-file", "blob", blob], { home, maxBuffer: cap + 1 });
    if (bytes.length > cap) throw new OffRailGitReadError("too_large", `The blob exceeds ${cap} bytes; nothing was written.`);
    writeNew(target, bytes);
    return { ok: true, action: "show", rev: commit, path: relPath, blob, outputPath: target, bytes: bytes.length, sha256: sha256(bytes) };
  });
}

/**
 * Entry: open session, then ownership, then the action. Every refusal is a structured { ok: false }
 * carrying metadata only. `deps` is for tests and for guardrailsGitRead:
 * { getActiveSession, checkLease, outputCapBytes, metaMaxBufferBytes }. The MCP handler never passes it.
 */
export function offRailGitRead(projectRoot, input, { token = null, leaseRoot = projectRoot } = {}, deps = {}) {
  try {
    assertActiveSession(deps.getActiveSession);
    assertOffRailOwner({ token, leaseRoot }, deps.checkLease);
    if (input?.action === "diff") return offRailDiff(projectRoot, input, deps);
    if (input?.action === "show") return offRailShow(projectRoot, input, deps);
    throw new OffRailGitReadError("invalid_action", "action must be 'diff' or 'show'.");
  } catch (err) {
    if (err instanceof OffRailGitReadError) {
      return {
        ok: false,
        reason: err.reason,
        message: err.message,
        ...(err.keys ? { keys: err.keys } : {}),
        ...(err.paths ? { paths: err.paths } : {}),
        ...(err.gitCause ? { gitCause: err.gitCause } : {}),
      };
    }
    // Any other thrown value (a Node fs error from a temporary-directory call, for example) is named by
    // its class and code only (describeWriteError): its message holds syscall text and paths no refusal
    // was written to show, and its own reason, keys or paths are not this module's to relay.
    return { ok: false, reason: "error", message: `rks_offrail_git_read stopped on an unexpected error: ${describeWriteError(err)}` };
  }
}
