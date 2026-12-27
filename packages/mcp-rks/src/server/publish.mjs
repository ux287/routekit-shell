import fs from "fs";
import path from "path";
import yaml from "js-yaml";
import { spawnSync } from "child_process";
import { getTelemetryCollector } from "@routekit/telemetry";
import { loadPrivateTerms, scanMirrorForPrivateTerms } from "./private-terms.mjs";

// --- Transform helpers ---

function patternToRegex(pattern) {
  const special = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']);
  let result = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      result += '.*';
      i += 2;
    } else if (ch === '*') {
      result += '[^/]*';
      i += 1;
    } else if (special.has(ch)) {
      result += '\\' + ch;
      i += 1;
    } else {
      result += ch;
      i += 1;
    }
  }
  return new RegExp('^' + result + '$');
}

function extractRest(filePath, pattern) {
  const dblIdx = pattern.indexOf('**');
  const sglIdx = pattern.indexOf('*');
  const idx = dblIdx >= 0 ? dblIdx : sglIdx;
  if (idx < 0) return '';
  const isDouble = dblIdx >= 0 && dblIdx === idx;
  const prefix = pattern.slice(0, idx);
  const suffix = isDouble ? pattern.slice(idx + 2) : pattern.slice(idx + 1);
  const start = prefix.length;
  const end = suffix.length > 0 ? filePath.length - suffix.length : filePath.length;
  return filePath.slice(start, end);
}

function getTransformRoot(matchPattern) {
  const parts = matchPattern.split('/');
  const wildcardIdx = parts.findIndex(p => p.includes('*'));
  if (wildcardIdx <= 0) return '';
  return parts.slice(0, wildcardIdx).join('/');
}

function walkFiles(dir, baseDir = dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath, baseDir));
    } else {
      files.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
    }
  }
  return files;
}

/**
 * Apply file rename transforms to an extracted archive directory.
 * After all rules run, files in transform root directories that were not
 * matched by any rule are deleted (allowlist behavior).
 */
export function applyTransforms(tmpDir, transforms) {
  if (!transforms || transforms.length === 0) {
    return { renamedFiles: [], deletedFiles: [] };
  }

  const allFiles = walkFiles(tmpDir);
  const renamedFiles = [];
  const touchedOriginals = new Set();
  const transformRoots = new Set();

  for (const rule of transforms) {
    const { match, rename } = rule;
    const regex = patternToRegex(match);
    const root = getTransformRoot(match);
    if (root) transformRoots.add(root);

    for (const relPath of allFiles) {
      if (!regex.test(relPath)) continue;

      const rest = extractRest(relPath, match);
      const dest = rename.replace('{rest}', rest);

      touchedOriginals.add(relPath);

      if (dest === relPath) continue;

      const srcAbs = path.join(tmpDir, relPath);
      const destAbs = path.join(tmpDir, dest);

      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.renameSync(srcAbs, destAbs);

      renamedFiles.push({ from: relPath, to: dest });
    }
  }

  const deletedFiles = [];
  for (const relPath of allFiles) {
    if (touchedOriginals.has(relPath)) continue;

    const underRoot = [...transformRoots].some(root =>
      relPath.startsWith(root + '/') || relPath === root
    );

    if (underRoot) {
      const absPath = path.join(tmpDir, relPath);
      if (fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
        deletedFiles.push(relPath);
      }
    }
  }

  return { renamedFiles, deletedFiles };
}

// The substitution sentinel carried by the delivered .claude/skills tree. It is NOT a
// projectId and never equals `from` or `to`; it is a distinct token from the surviving
// placeholder that children resolve at CLAUDE.md-read time.
const SOURCE_PROJECT_SENTINEL = "__RKS_SOURCE_PROJECT__";

/**
 * Normalize the project IDENTITY in a static-export snapshot.
 *
 * The dev repo has one identity (e.g. "routekit-shell-core"); the published product has
 * another ("routekit-shell"). Because the export is a byte-copy of the dev tree, the dev
 * identity leaks into the snapshot's package name, registry id, MCP env, Dispatcher config,
 * and the setup-script fallbacks. This rewrites ONLY those identity locations to `to`, using
 * targeted key/line edits — NEVER a global string replace, which would corrupt package-lock
 * integrity hashes, the `<org>/<repo>` URLs, and the `tests/**` fixtures that assert the
 * literal on purpose. Runs on the extracted temp snapshot only; the dev repo is untouched.
 *
 * Idempotent and defensive: missing/malformed files are skipped. Returns the changed paths.
 */
export function normalizeExportIdentity(tmpDir, from, to, { log = () => {} } = {}) {
  if (!from || !to || from === to) return { changed: [] };
  const changed = [];

  const editJson = (rel, mutate) => {
    const abs = path.join(tmpDir, rel);
    if (!fs.existsSync(abs)) return;
    let json;
    try {
      json = JSON.parse(fs.readFileSync(abs, "utf-8"));
    } catch {
      return; // malformed — leave untouched
    }
    if (mutate(json)) {
      fs.writeFileSync(abs, JSON.stringify(json, null, 2) + "\n");
      changed.push(rel);
    }
  };

  const editText = (rel, transform) => {
    const abs = path.join(tmpDir, rel);
    if (!fs.existsSync(abs)) return;
    const before = fs.readFileSync(abs, "utf-8");
    const after = transform(before);
    if (after !== before) {
      fs.writeFileSync(abs, after);
      changed.push(rel);
    }
  };

  // 1. package.json — the package name.
  editJson("package.json", (j) => {
    if (j.name === from) { j.name = to; return true; }
    return false;
  });

  // 2. package-lock.json — top-level name + the root package entry name (npm v2/v3 shape).
  //    ONLY the name fields; resolved/integrity/version are never touched.
  editJson("package-lock.json", (j) => {
    let c = false;
    if (j.name === from) { j.name = to; c = true; }
    if (j.packages && j.packages[""] && j.packages[""].name === from) {
      j.packages[""].name = to;
      c = true;
    }
    return c;
  });

  // 3. .rks/project.json — the registry id readProjectId() adopts on the clone.
  editJson(".rks/project.json", (j) => {
    if (j.id === from) { j.id = to; return true; }
    return false;
  });

  // 4. .mcp.json.example — every server's ROUTEKIT_PROJECT_ID.
  editJson(".mcp.json.example", (j) => {
    let c = false;
    for (const srv of Object.values(j.mcpServers || {})) {
      if (srv?.env?.ROUTEKIT_PROJECT_ID === from) {
        srv.env.ROUTEKIT_PROJECT_ID = to;
        c = true;
      }
    }
    return c;
  });

  // 5. CLAUDE.md — the Dispatcher projectId governing the clone. In the PUBLIC export every
  //    `from` occurrence is an identity reference, so normalize them all.
  editText("CLAUDE.md", (s) => s.split(from).join(to));
  // backlog.feat.cursor-shell-repo-rules: the shell's Cursor rule is CLAUDE.md behind an
  // identity-free header, so the same rewrite keeps it equal to a fresh render in the mirror.
  editText(".cursor/rules/rks-shell-dispatcher.mdc", (s) => s.split(from).join(to));
  // backlog.feat.shell-cursor-mcp-json-portable-published: the shell's committed Cursor MCP config
  // carries rks-gov's ROUTEKIT_PROJECT_ID; rewrite it exactly as step 4 does for .mcp.json.example.
  editJson(".cursor/mcp.json", (j) => {
    let c = false;
    for (const srv of Object.values(j.mcpServers || {})) {
      if (srv?.env?.ROUTEKIT_PROJECT_ID === from) {
        srv.env.ROUTEKIT_PROJECT_ID = to;
        c = true;
      }
    }
    return c;
  });

  // 6. scripts/setup.mjs — readProjectId()'s fallback literals + its doc comment. Same
  //    reasoning: in the export the only `from` occurrences are the identity fallbacks.
  editText("scripts/setup.mjs", (s) => s.split(from).join(to));

  // 7. The delivered .claude/skills tree — the SUBSTITUTION SENTINEL, not `from`.
  //    The exported skills carry `__RKS_SOURCE_PROJECT__` in projectId-VALUE position, which
  //    bootstrap/sync/vendor resolve for a child. The mirror is delivered ready-to-run, so the
  //    sentinel must resolve to the mirror's own id here too. Still TARGETED, never global:
  //    scoped to this one tree and to this one token, so package-lock integrity hashes,
  //    `<org>/<repo>` URLs and the `tests/**` fixtures are untouched.
  //
  //    ORDERING, MANDATORY: this sits AFTER the `from === to` short-circuit above. The
  //    ACCEPTED CONSEQUENCE is that a `from === to` export leaves sentinels unsubstituted —
  //    which cannot arise for the real rks-public profile (routekit-shell-core → routekit-shell).
  //    The SURVIVING placeholder token is a DIFFERENT token and is deliberately not touched.
  const skillsRoot = path.join(tmpDir, ".claude", "skills");
  if (fs.existsSync(skillsRoot)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(abs); continue; }
        if (!entry.name.endsWith(".md")) continue;
        const before = fs.readFileSync(abs, "utf-8");
        const after = before.split(SOURCE_PROJECT_SENTINEL).join(to);
        if (after !== before) {
          fs.writeFileSync(abs, after);
          changed.push(path.relative(tmpDir, abs).split(path.sep).join("/"));
        }
      }
    };
    walk(skillsRoot);
  }

  log(`identity: ${from} → ${to} in ${changed.length} file(s)${changed.length ? ": " + changed.join(", ") : ""}`);
  return { changed };
}

/**
 * Load publish profiles from project config
 */
export function loadPublishProfiles(projectRoot) {
  const configPath = path.join(projectRoot, ".routekit", "publish-profiles.yaml");
  
  if (!fs.existsSync(configPath)) {
    return { profiles: {}, remotes: {} };
  }
  
  try {
    const content = fs.readFileSync(configPath, "utf-8");
    return yaml.load(content) || { profiles: {}, remotes: {} };
  } catch (err) {
    return { profiles: {}, remotes: {}, error: err.message };
  }
}

/**
 * Get profile by name
 */
export function getProfile(projectRoot, profileName) {
  const config = loadPublishProfiles(projectRoot);
  return config.profiles?.[profileName] || null;
}

/**
 * Get remote configuration by name
 */
export function getRemoteConfig(projectRoot, remoteName) {
  const config = loadPublishProfiles(projectRoot);
  return config.remotes?.[remoteName] || null;
}

/**
 * The complete set of keys a `remotes.<name>` entry may carry. A typo'd sibling key
 * (`enabeld: false`) cannot be caught by value checking, so the RESOLVED entry is validated
 * against this set and an unknown key BLOCKS the publish.
 */
export const KNOWN_REMOTE_KEYS = ["url", "profile", "branch", "enabled"];

/** Render an offending value for an error message without losing its type. */
function describeValue(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value) || (value && typeof value === "object")) {
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  return String(value);
}

/**
 * Validate the RESOLVED remote entry — the one this publish is actually about to push to.
 *
 * Deliberately NOT called from `loadPublishProfiles`: load-time validation would validate
 * every entry in the file, so one stale unrelated entry would brick publishing, and it would
 * change `listRemotes` / `rks_publish_profiles` behaviour. (ARCH D2.)
 *
 * Returns `null` when the publish may proceed. Otherwise returns a publish-result object
 * whose `ok` is NOT truthy, discriminated as:
 *   - SKIP  → `{ ok: false, suppressed: true, reason }`  (operator disarmed the remote)
 *   - BLOCK → `{ ok: false, blocked: true, error }`      (ambiguous/unknown config — fail closed)
 */
export function validateRemoteEntry(name, entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;

  const unknownKeys = Object.keys(entry).filter((k) => !KNOWN_REMOTE_KEYS.includes(k));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      blocked: true,
      remote: name,
      error:
        `Remote "${name}" in .routekit/publish-profiles.yaml carries unknown key(s): ` +
        `${unknownKeys.map((k) => `"${k}"`).join(", ")}. Known keys are: ` +
        `${KNOWN_REMOTE_KEYS.join(", ")}. Publish BLOCKED (fail closed — a typo'd suppression ` +
        `key must never be read as permission).`,
    };
  }

  if (!Object.prototype.hasOwnProperty.call(entry, "enabled")) return null; // absent → proceed
  if (entry.enabled === true) return null; // literal boolean true → proceed

  if (entry.enabled === false) {
    return {
      ok: false,
      suppressed: true,
      remote: name,
      reason:
        `Remote "${name}" is disarmed: .routekit/publish-profiles.yaml sets ` +
        `remotes.${name}.enabled: false. Publish SKIPPED — no push was attempted.`,
    };
  }

  return {
    ok: false,
    blocked: true,
    remote: name,
    error:
      `Remote "${name}" has a malformed "enabled" value: ${describeValue(entry.enabled)} ` +
      `(type ${Array.isArray(entry.enabled) ? "array" : typeof entry.enabled}). It must be a ` +
      `literal boolean true or false. Publish BLOCKED (fail closed — a malformed suppression ` +
      `flag is never read as permission).`,
  };
}

/**
 * Generate git archive exclude arguments from profile
 */
export function generateExcludeArgs(profile) {
  if (!profile?.exclude || profile.exclude.length === 0) {
    return [];
  }

  const args = [];
  for (const pattern of profile.exclude) {
    if (pattern.startsWith("!")) {
      continue; // git archive doesn't support negation
    }
    args.push(`--exclude=${pattern}`);
  }
  return args;
}

// --- Prompt-free, time-limited spawns (backlog.fix.publish-noninteractive-bounded) ---

// All limits in one non-interactive publish, with the secret scan, must add up to 900s or less.
const GIT_CONFIG_TIMEOUT_MS = 10_000;
const GIT_LOCAL_TIMEOUT_MS = 30_000;
const GIT_SNAPSHOT_TIMEOUT_MS = 60_000;
const MIRROR_PUSH_TIMEOUT_MS = 120_000;
const SSH_CONNECT_TIMEOUT_SECONDS = 15;
// `git commit` lists every file of the snapshot, which can pass the 1MB spawnSync default.
const SPAWN_MAX_BUFFER = 512 * 1024 * 1024;

/** An error with a machine-readable `reason`; its message states the next step. */
class PublishStepError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/** Absent env (interactive, or an older caller) inherits process.env as before. */
function envOption(env) {
  return env ? { env } : {};
}

function spawnFailed(result) {
  return Boolean(result.error) || result.status !== 0;
}

function spawnTimedOut(result) {
  return result.error?.code === "ETIMEDOUT";
}

function failureDetail(result) {
  const text = [result.stderr, result.stdout, result.error?.message]
    .map((v) => (typeof v === "string" || Buffer.isBuffer(v) ? v.toString().trim() : ""))
    .find(Boolean);
  return text || `exit status ${result.status ?? "null"}${result.signal ? `, signal ${result.signal}` : ""}`;
}

/** A failed step before the push: nothing reached the mirror. */
function stepError(name, result, timeoutMs) {
  const key = name.replace(/[^a-z]+/gi, "_");
  if (spawnTimedOut(result)) {
    return new PublishStepError(
      `${key}_timeout`,
      `${name} timed out after ${timeoutMs / 1000}s. Nothing was pushed; find out what is blocking it, then retry.`
    );
  }
  return new PublishStepError(
    `${key}_failed`,
    `${name} failed: ${failureDetail(result)}. Nothing was pushed; fix this, then retry.`
  );
}

function runGitStep(name, args, { cwd, env, timeout }) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    maxBuffer: SPAWN_MAX_BUFFER,
    timeout,
    ...envOption(env),
  });
  if (spawnFailed(result)) throw stepError(name, result, timeout);
  return result;
}

/** Ask git for a remote's URL. A spawn error or timeout is a failure, not "no such remote". */
function probeRemote(projectRoot, remoteName, env) {
  const result = spawnSync("git", ["remote", "get-url", remoteName], {
    cwd: projectRoot,
    encoding: "utf-8",
    timeout: GIT_CONFIG_TIMEOUT_MS,
    ...envOption(env),
  });
  if (result.error || result.status === null) {
    const err = stepError("git remote get-url", result, GIT_CONFIG_TIMEOUT_MS);
    return { exists: false, failure: { reason: err.reason, error: err.message } };
  }
  return { exists: result.status === 0 };
}

/**
 * Add the batch options to an SSH command. OpenSSH uses the first value it sees, so a BatchMode the
 * user already set is changed to `yes` in place; appending alone would lose to `BatchMode=no`.
 * Host-key checking is never touched.
 */
function withBatchOptions(sshCommand) {
  const base = sshCommand.trim().replace(/(-[a-z0-9]*o\s*["']?\s*BatchMode\s*[=\s]\s*["']?)[^\s"']+/gi, "$1yes");
  return `${base} -o BatchMode=yes -o ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`;
}

/**
 * The environment for every git call of a non-interactive publish. Returns `{ env }`, or
 * `{ failure }` when the user's core.sshCommand could not be read. Never changes process.env.
 * SSH command order: GIT_SSH_COMMAND, core.sshCommand, GIT_SSH, then plain ssh.
 */
function buildPromptFreeEnv(projectRoot) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    // Empty but set: git then skips core.askPass and SSH_ASKPASS too.
    GIT_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
  };

  let base = (process.env.GIT_SSH_COMMAND || "").trim();
  if (!base) {
    const result = spawnSync("git", ["config", "--get", "core.sshCommand"], {
      cwd: projectRoot,
      encoding: "utf-8",
      timeout: GIT_CONFIG_TIMEOUT_MS,
      env,
    });
    // Exit status 1 means the key is not set.
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      const err = stepError("git config core.sshCommand", result, GIT_CONFIG_TIMEOUT_MS);
      return { failure: { reason: err.reason, error: err.message } };
    }
    if (result.status === 0) base = String(result.stdout || "").trim();
  }
  if (!base && process.env.GIT_SSH) {
    // GIT_SSH is a program path, while GIT_SSH_COMMAND is shell text, so quote it.
    base = `'${process.env.GIT_SSH.replace(/'/g, "'\\''")}'`;
  }
  env.GIT_SSH_COMMAND = withBatchOptions(base || "ssh");
  return { env };
}

/** Turn a failed mirror push into a named reason whose message says what to do next. */
function classifyPushFailure(result) {
  if (spawnTimedOut(result)) {
    return new PublishStepError(
      "network_timeout",
      `git push timed out after ${MIRROR_PUSH_TIMEOUT_MS / 1000}s. The mirror's state is unknown: the push may or ` +
        "may not have landed. Check the network and the mirror, then retry."
    );
  }
  const detail = failureDetail(result);
  // A changed or revoked key can mean an attack. Test it first: ssh prints the generic
  // "verification failed" line for it as well, and the unknown-key advice would be unsafe.
  if (/HOST IDENTIFICATION HAS CHANGED|host key for .* has changed|REVOKED HOST KEY/i.test(detail)) {
    return new PublishStepError(
      "push_failed",
      `git push failed: ${detail}\nThe server's SSH host key is not the one this machine trusts. Compare it with ` +
        "the fingerprint the host publishes before doing anything else."
    );
  }
  if (/Host key verification failed|No .* host key is known for/i.test(detail)) {
    return new PublishStepError(
      "ssh_host_key_unknown",
      `git push failed: ${detail}\nThe SSH host key is not known on this machine. In your own terminal, run ` +
        "`ssh -T git@github.com`, check the fingerprint, accept the key, then retry."
    );
  }
  if (/Permission denied \(/i.test(detail)) {
    return new PublishStepError(
      "ssh_auth_denied",
      `git push failed: ${detail}\nThe server refused this machine's key. Add or load an SSH key for the account, ` +
        "then retry."
    );
  }
  if (/connect[^\n]*timed out|operation timed out/i.test(detail)) {
    return new PublishStepError(
      "network_timeout",
      `git push failed: ${detail}\nThe connection timed out. Check the network, then retry.`
    );
  }
  return new PublishStepError("push_failed", `git push failed: ${detail}\nFix what git reports above, then retry.`);
}

/** A listing failure is always a refusal: without the file list the excludes cannot be enforced. */
function headFilesUnlisted(result) {
  const why = spawnTimedOut(result)
    ? `git ls-tree timed out after ${GIT_LOCAL_TIMEOUT_MS / 1000}s`
    // Not failureDetail: on a too-large listing its stdout is the (private) file list itself.
    : `git ls-tree failed: ${String(result.stderr || "").trim() || result.error?.message || `exit status ${result.status ?? "null"}`}`;
  return {
    reason: "head_files_unlisted",
    error: `Cannot list the files in HEAD (${why}), so the publish profile cannot be enforced. Nothing was pushed; fix this, then retry.`,
  };
}

/** List the files in the HEAD tree (not the index). Returns `{ files }` or `{ failure }`. */
function readHeadFiles(projectRoot, env) {
  const res = spawnSync("git", ["ls-tree", "-r", "HEAD", "--name-only"], {
    cwd: projectRoot,
    encoding: "utf-8",
    maxBuffer: SPAWN_MAX_BUFFER,
    timeout: GIT_LOCAL_TIMEOUT_MS,
    ...envOption(env),
  });
  if (spawnFailed(res)) return { failure: headFilesUnlisted(res) };
  return { files: res.stdout.split("\n").filter(Boolean) };
}

/**
 * Enumerate the files in the HEAD tree, so glob include patterns can be resolved to exact paths.
 * Returns null if git fails; publish() itself uses readHeadFiles and refuses instead.
 */
function listHeadFiles(projectRoot, env) {
  return readHeadFiles(projectRoot, env).files ?? null;
}

// --- Exclude enforcement (backlog.fix.publish-refuses-unenforced-excludes) ---

/** Show a rule in an error, with control, invisible and odd space characters written as \uXXXX. */
function describeRule(rule) {
  return describeValue(rule).replace(/[\p{Cc}\p{Cf}\p{Cs}]|[^\S ]/gu, (chars) =>
    [...Array(chars.length).keys()]
      .map((i) => `\\u${chars.charCodeAt(i).toString(16).padStart(4, "0")}`)
      .join("")
  );
}

/** Why an exclude rule cannot be enforced, or null. Such a rule would silently match no file. */
function excludeRuleProblem(rule) {
  const useStar = "To match a name with that character, put * in its place.";
  if (typeof rule !== "string") return "it is not text";
  if (!rule.trim()) return "it is empty";
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(rule)) return `it has a control or invisible character. ${useStar}`;
  const bad = rule.match(/[?\\{}|,;]/);
  if (bad) return `it has the character ${bad[0]}, which is not supported. ${useStar}`;
  if (/[!@+*]\(/.test(rule)) return `it has a pattern group such as !(a), which is not supported. ${useStar}`;
  if (/^['"`]/.test(rule)) return `it starts with a quote mark. ${useStar}`;
  if (/^(\/|~\/|:|[A-Za-z]:\/)/.test(rule)) return "it must be a path inside the repository, such as notes/";
  if (rule.includes("//")) return "it has an empty path part (//)";
  for (const part of rule.replace(/\/$/, "").split("/")) {
    if (part === "." || part === "..") return `it has the path part ${part}`;
    if (part !== part.trim()) return `it has a path part that starts or ends with a space. ${useStar}`;
  }
  return null;
}

/** Refuse an exclude list with any rule that cannot be enforced. Returns a failure or null. */
function checkExcludeRules(exclude) {
  if (exclude === undefined || exclude === null) return null;
  const refuse = (what) => ({
    reason: "exclude_rule_unenforceable",
    error: `${what} Nothing was pushed; correct .routekit/publish-profiles.yaml, then retry.`,
  });
  if (!Array.isArray(exclude)) {
    return refuse(`The profile's exclude value ${describeRule(exclude)} is not a list.`);
  }
  for (const rule of exclude) {
    const problem = excludeRuleProblem(rule);
    if (problem) return refuse(`Exclude rule ${describeRule(rule)} cannot be enforced: ${problem}.`.replace(/\.\.$/, "."));
  }
  return null;
}

/** A `*` rule that ends in `/`: everything below the folders it names; a whole-part `**` may be no folder. */
function starFolderRegex(rule) {
  let source = "";
  for (const token of rule.match(/\*\*|\*|[^*]/g)) {
    if (token === "**") source += "[^]*";
    else if (token === "*") source += "[^/]*";
    else if (token === "/" && /(^|\/|\)\?)\[\^\]\*$/.test(source)) source = `${source.slice(0, -"[^]*".length)}(?:[^]*/)?`;
    else source += token.replace(/[.+^$()[\]{}|\\?]/, "\\$&");
  }
  return new RegExp(`^${source}[^]*$`);
}

/**
 * The strict exclude matcher: everything applyExclude matches, plus everything below a named folder.
 * `!` has no special meaning and rule order does not matter. Each rule is tried as written and in
 * Unicode NFC form, so it only ever matches more than applyExclude.
 */
function createExcludeMatcher(exclude) {
  const tests = [];
  for (const rule of exclude || []) {
    for (const form of new Set([rule, rule.normalize("NFC")])) {
      // The `s` flag lets `**` match a name with a line break.
      const rx = new RegExp(patternToRegex(form).source, "s");
      tests.push((p) => rx.test(p));
      if (!form.includes("*")) {
        const folder = form.replace(/\/$/, "");
        tests.push((p) => p === folder || p.startsWith(`${folder}/`));
      } else if (form.endsWith("/")) {
        const below = starFolderRegex(form);
        tests.push((p) => below.test(p));
      }
    }
  }
  return (filePath) => {
    const nfc = filePath.normalize("NFC");
    return tests.some((t) => t(filePath) || (nfc !== filePath && t(nfc)));
  };
}

/** Non-folder entries below dir, relative to it, with their real names. Links are not followed. */
function listExportEntries(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listExportEntries(path.join(dir, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`]
  );
}

/** Last line of defence: drop every excluded file from the unpacked export, or throw. */
function removeExcludedFiles(exportDir, exclude) {
  if (!exclude || exclude.length === 0) return;
  const isExcluded = createExcludeMatcher(exclude);
  const stop = (file, why) =>
    new PublishStepError(
      "excluded_file_not_removed",
      `Excluded file ${JSON.stringify(file)} could not be removed from the export (${why}). Nothing was pushed; fix this, then retry.`
    );
  const listEntries = () => {
    try {
      return listExportEntries(exportDir);
    } catch (err) {
      throw new PublishStepError(
        "export_unreadable",
        `Cannot read the unpacked export, so the excludes cannot be enforced (${err.message}). Nothing was pushed; fix this, then retry.`
      );
    }
  };
  for (const file of listEntries().filter(isExcluded)) {
    try {
      fs.rmSync(path.join(exportDir, file));
    } catch (err) {
      throw stop(file, err.message);
    }
  }
  const left = listEntries().find(isExcluded);
  if (left !== undefined) throw stop(left, "it is still there");
}

/**
 * Generate git archive include path arguments from profile.
 * Returned as plain positional path args appended after the tree-ish; when
 * non-empty, git archive restricts output to only these paths.
 *
 * Literal paths (`README.md`) and directory prefixes (`packages/`) are valid git
 * archive pathspecs as-is. Glob patterns (`notes/public.**`, `*`) are resolved here against the
 * HEAD file list, using the same `patternToRegex()` semantics as transforms. They must not reach
 * git archive: it expands globs by its own rules (`*` crosses `/`) and knows nothing of excludes.
 * `projectRoot` is required to expand globs; without it (or if git fails) the patterns
 * are returned unchanged (back-compat; publish() refuses before that can happen).
 */
/**
 * Apply an optional `profile.exclude` denylist to an already-resolved include set.
 * Each exclude glob is compiled with the same `patternToRegex()` semantics as includes.
 * `git archive` has no `--exclude`, so this post-filter (over the set we resolve
 * ourselves) is the ONLY place a surgical per-file drop under a broad include glob
 * (e.g. a `.bak` under `packages/**`, or `scripts/publish-to-ux287.mjs` under `scripts/**`)
 * can live. Absent/empty exclude is a no-op (back-compat). Returns a new array.
 */
export function applyExclude(paths, exclude) {
  if (!exclude || exclude.length === 0) return paths;
  const denyRx = exclude.map((p) => patternToRegex(p));
  return paths.filter((f) => !denyRx.some((rx) => rx.test(f)));
}

export function generateIncludeArgs(profile, projectRoot, env) {
  return resolveIncludeArgs(profile, () => (projectRoot ? listHeadFiles(projectRoot, env) : null));
}

function resolveIncludeArgs(profile, getHeadFiles) {
  if (!profile?.include || profile.include.length === 0) {
    return [];
  }
  const patterns = profile.include;
  const hasGlob = patterns.some((p) => p.includes("*"));
  let result;
  if (!hasGlob) {
    // All literal paths / directory prefixes — valid pathspecs as-is.
    result = [...patterns];
  } else {
    const headFiles = getHeadFiles();
    if (!headFiles) {
      // Cannot enumerate (no projectRoot / git failure): return patterns unchanged.
      result = [...patterns];
    } else {
      const resolved = new Set();
      for (const pattern of patterns) {
        if (!pattern.includes("*")) {
          resolved.add(pattern); // literal path or directory prefix
          continue;
        }
        const rx = patternToRegex(pattern);
        for (const f of headFiles) {
          if (rx.test(f)) resolved.add(f);
        }
      }
      result = [...resolved];
    }
  }
  // Post-filter denylist applies to whichever set we're about to return (all branches).
  return applyExclude(result, profile.exclude);
}

/**
 * Check if remote exists in git config
 */
export function remoteExists(projectRoot, remoteName, env) {
  return probeRemote(projectRoot, remoteName, env).exists;
}

/**
 * Add a remote if it doesn't exist
 */
export function addRemote(projectRoot, remoteName, url, env) {
  const probe = probeRemote(projectRoot, remoteName, env);
  if (probe.failure) return { ok: false, existed: false, ...probe.failure };
  if (probe.exists) {
    return { ok: true, existed: true };
  }

  const result = spawnSync("git", ["remote", "add", remoteName, url], {
    cwd: projectRoot,
    encoding: "utf-8",
    timeout: GIT_CONFIG_TIMEOUT_MS,
    ...envOption(env),
  });

  if (spawnFailed(result)) {
    const err = stepError("git remote add", result, GIT_CONFIG_TIMEOUT_MS);
    return { ok: false, existed: false, reason: err.reason, error: err.message };
  }
  return { ok: true, existed: false, error: null };
}

// --- Mirror secret scan (backlog.security.publish-mirror-secret-scan) ---

const GITLEAKS_SCAN_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Resolve the gitleaks command: the pinned, verified copy at
 * `<git-common-dir>/rks-tools/gitleaks/gitleaks` (provisioned by scripts/install-git-hooks.mjs)
 * when it exists and is executable, else bare `gitleaks` from PATH. The common dir may be
 * printed relative (`.git`), so it is resolved against projectRoot. Goes through the module's
 * spawnSync so test mocks intercept it; an empty stdout falls back to PATH.
 */
export function resolveGitleaksCommand(projectRoot, env) {
  const res = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: projectRoot,
    encoding: "utf-8",
    timeout: 30_000,
    ...envOption(env),
  });
  const commonDir = res && res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() : "";
  if (commonDir) {
    const candidate = path.join(path.resolve(projectRoot, commonDir), "rks-tools", "gitleaks", "gitleaks");
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      /* absent or not executable → PATH */
    }
  }
  return "gitleaks";
}

/**
 * Filesystem-scan the assembled mirror (cwd = tmpDir, source `.`) with the project-root
 * .gitleaks.toml. Clean ONLY on an observed status of exactly 0 with no spawn error; every other
 * outcome throws. Findings are reported by File, RuleID and StartLine only — never Secret, Match
 * or Line. gitleaks 8.30.1 loads `<source>/.gitleaksignore` unconditionally, and
 * `--gitleaks-ignore-path` does not isolate the mirror from it, so a mirror carrying a root
 * `.gitleaksignore` is refused before any spawn (backlog.security.publish-mirror-gitleaksignore-refusal).
 */
export function scanMirrorForSecrets(projectRoot, tmpDir, reportPath, env) {
  const ignoreFile = path.join(tmpDir, ".gitleaksignore");
  let ignorePresent = false;
  try {
    fs.lstatSync(ignoreFile);
    ignorePresent = true;
  } catch {
    ignorePresent = false;
  }
  if (ignorePresent) {
    throw new Error(
      "Publish refused: the mirror tree contains .gitleaksignore, which gitleaks would load and " +
        "use to suppress findings in the published tree. Remove it from the publish include set."
    );
  }
  const absRoot = path.resolve(projectRoot);
  fs.rmSync(reportPath, { force: true });

  const command = resolveGitleaksCommand(absRoot, env);
  const result = spawnSync(
    command,
    [
      "dir", ".",
      "--config", path.join(absRoot, ".gitleaks.toml"),
      "--gitleaks-ignore-path", absRoot,
      "--redact",
      "--no-banner",
      "--exit-code", "1",
      "--report-format", "json",
      "--report-path", reportPath,
    ],
    { cwd: tmpDir, encoding: "utf-8", timeout: GITLEAKS_SCAN_TIMEOUT_MS }
  );

  if (result?.error) {
    if (result.error.code === "ENOENT") {
      throw new Error(
        `Publish refused: gitleaks is unavailable (${command} not found); the mirror cannot be ` +
          `secret-scanned. Install gitleaks (node scripts/install-git-hooks.mjs provisions the pinned copy).`
      );
    }
    throw new Error(`Publish refused: secret scan failed (gitleaks spawn error: ${result.error.code || result.error.message})`);
  }

  if (result?.status === 0) return;

  if (result?.status === 1) {
    let findings = null;
    try {
      findings = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
    } catch {
      findings = null;
    }
    if (Array.isArray(findings) && findings.length > 0) {
      const lines = findings.map((f) => {
        const file = f && typeof f.File === "string" ? f.File : "<unknown file>";
        const rule = f && typeof f.RuleID === "string" ? f.RuleID : "<unknown rule>";
        const line = f && Number.isInteger(f.StartLine) ? `:${f.StartLine}` : "";
        return `  - ${file}${line} (rule: ${rule})`;
      });
      throw new Error(
        `Publish refused: secret scan found ${findings.length} finding(s) in the mirror tree:\n${lines.join("\n")}`
      );
    }
    throw new Error(
      "Publish refused: secret scan failed (gitleaks exited 1 without a readable, non-empty findings report)"
    );
  }

  throw new Error(
    `Publish refused: secret scan failed (gitleaks exit status ${result?.status ?? "null"}` +
      `${result?.signal ? `, signal ${result.signal}` : ""})`
  );
}

/**
 * Publish filtered project to remote
 */
export async function publish(projectRoot, options = {}) {
  const {
    remote,
    profile: profileName = "app-only",
    branch = "main",
    dryRun = false,
    message = "Publish from RKS",
  } = options;
  
  const collector = getTelemetryCollector();
  collector.emit("publish.start", options.projectId || "unknown", {
    remote,
    profile: profileName,
    branch,
    dryRun,
  });
  
  // Load profile
  const profile = getProfile(projectRoot, profileName);
  if (!profile) {
    const error = `Profile "${profileName}" not found`;
    collector.emit("publish.failed", options.projectId || "unknown", { error });
    return { ok: false, error };
  }
  
  // Check/setup remote
  const remoteConfig = getRemoteConfig(projectRoot, remote);

  // Suppression / fail-closed validation of the RESOLVED remote entry. This sits BEFORE the
  // `if (remoteConfig?.url)` branch on purpose: an entry with `enabled: false` and no `url`
  // must not fall through to the `else if (!remoteExists(...))` fallback and force-push to a
  // locally-configured git remote of the same name (ARCH D1). It also sits before the dry-run
  // block, so a disarmed remote returns the suppressed result rather than a preview (ARCH D4),
  // and before any temp-export work — no snapshot is built for a push that will not happen.
  const remoteGuard = validateRemoteEntry(remote, remoteConfig);
  if (remoteGuard) {
    if (remoteGuard.suppressed) {
      collector.emit("publish.skipped", options.projectId || "unknown", {
        remote,
        profile: profileName,
        branch,
        reason: remoteGuard.reason,
      });
      console.log(`[publish] ${remoteGuard.reason}`);
    } else {
      collector.emit("publish.failed", options.projectId || "unknown", {
        error: remoteGuard.error,
      });
    }
    return { ...remoteGuard, profile: profileName, branch };
  }

  // Non-interactive is the default: only a literal `interactive: true` (a person at a terminal) may
  // be prompted. Built after the guard above so a suppressed or blocked remote makes no spawns.
  const interactive = options.interactive === true;
  const failSetup = (failure) => {
    collector.emit("publish.failed", options.projectId || "unknown", { error: failure.error });
    return { ok: false, reason: failure.reason, error: failure.error };
  };
  let env;
  if (!interactive) {
    const promptFree = buildPromptFreeEnv(projectRoot);
    if (promptFree.failure) return failSetup(promptFree.failure);
    env = promptFree.env;
  }

  if (remoteConfig?.url) {
    const addResult = addRemote(projectRoot, remote, remoteConfig.url, env);
    if (!addResult.ok) return failSetup(addResult);
  } else {
    const probe = probeRemote(projectRoot, remote, env);
    if (probe.failure) return failSetup(probe.failure);
    if (!probe.exists) {
      const error = `Remote "${remote}" not found and no URL configured`;
      collector.emit("publish.failed", options.projectId || "unknown", { error });
      return { ok: false, error };
    }
  }

  // Refuse any exclude rule that would silently match nothing, before any listing or archive.
  const ruleFailure = checkExcludeRules(profile.exclude);
  if (ruleFailure) return failSetup(ruleFailure);

  // Private-terms list (opt-in per profile via `privateTerms`). Loaded before any listing or
  // archive, and in a dry run too: a bad value or a missing, unreadable or empty list refuses.
  let privateTerms = null;
  if (Object.hasOwn(profile, "privateTerms")) {
    try {
      privateTerms = loadPrivateTerms(projectRoot, profile.privateTerms);
    } catch (e) {
      return failSetup({ reason: "private_terms_unavailable", error: e.message });
    }
  }

  const hasTransforms = Boolean(profile.transforms && profile.transforms.length > 0);
  const needsHeadFiles =
    (profile.include || []).some((p) => p.includes("*")) ||
    (profile.exclude || []).length > 0 ||
    (dryRun && hasTransforms);
  let headFiles = [];
  if (needsHeadFiles) {
    const listing = readHeadFiles(projectRoot, env);
    if (listing.failure) return failSetup(listing.failure);
    headFiles = listing.files;
  }

  // Resolve the concrete include pathspecs, minus everything the excludes cover (git archive has
  // NO --exclude option). With no paths git archive exports the WHOLE repo, so a profile that has
  // an include key must never reach it with an empty list.
  const isExcluded = createExcludeMatcher(profile.exclude);
  const includeArgs = resolveIncludeArgs(profile, () => headFiles).filter((p) => !isExcluded(p));
  if (Object.hasOwn(profile, "include") && includeArgs.length === 0) {
    return failSetup({
      reason: "nothing_to_publish",
      error: `Profile "${profileName}" selects no files to publish. Nothing was pushed; check its include and exclude lists.`,
    });
  }

  if (dryRun) {
    const plannedRenames = [];

    for (const rule of hasTransforms ? profile.transforms : []) {
      const regex = patternToRegex(rule.match);
      for (const filePath of headFiles) {
        if (!regex.test(filePath)) continue;
        const rest = extractRest(filePath, rule.match);
        const dest = rule.rename.replace('{rest}', rest);
        if (dest !== filePath) {
          plannedRenames.push({ from: filePath, to: dest });
        }
      }
    }

    return {
      ok: true,
      dryRun: true,
      profile: profileName,
      remote,
      branch,
      excludePatterns: profile.exclude || [],
      includePatterns: profile.include || [],
      plannedRenames,
      identity: profile.identity?.from && profile.identity?.to ? profile.identity : null,
      message: privateTerms
        ? "Dry run - no changes made. Private list read; files were not checked against it."
        : "Dry run - no changes made",
    };
  }
  
  // Create temporary directory for filtered export
  const tmpDir = path.join(projectRoot, ".rks", "publish-tmp");
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true });
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  // The secret-scan JSON report lives OUTSIDE tmpDir so `git add -A` can never sweep it into the
  // mirror commit. Removed before the scan (no stale report is ever read) and in `finally`.
  const reportPath = path.join(projectRoot, ".rks", "publish-secret-scan.json");

  try {
    // Export filtered archive
    // Order: options (--format) → tree-ish → resolved (exclude-filtered) include paths
    const archiveResult = spawnSync(
      "git",
      ["archive", "--format=tar", "HEAD", ...includeArgs],
      // maxBuffer default is 1MB; a full framework snapshot tar is many MB, so raise it —
      // otherwise spawnSync fails silently with an empty stderr and a null status.
      {
        cwd: projectRoot,
        encoding: "buffer",
        maxBuffer: 512 * 1024 * 1024,
        timeout: GIT_SNAPSHOT_TIMEOUT_MS,
        ...envOption(env),
      }
    );

    if (spawnFailed(archiveResult)) {
      throw stepError("git archive", archiveResult, GIT_SNAPSHOT_TIMEOUT_MS);
    }
    
    // Extract to tmp directory
    const extractResult = spawnSync(
      "tar",
      ["-xf", "-"],
      {
        cwd: tmpDir,
        input: archiveResult.stdout,
        encoding: "utf-8",
        maxBuffer: SPAWN_MAX_BUFFER,
        timeout: GIT_SNAPSHOT_TIMEOUT_MS,
      }
    );

    if (spawnFailed(extractResult)) {
      throw stepError("tar extract", extractResult, GIT_SNAPSHOT_TIMEOUT_MS);
    }

    // Before transforms, so a rename cannot carry a file past its exclude rule.
    removeExcludedFiles(tmpDir, profile.exclude);

    if (hasTransforms) {
      applyTransforms(tmpDir, profile.transforms);
    }

    // Static-export identity normalization: rewrite the dev identity to the public product
    // identity in the snapshot ONLY (dev repo untouched). Opt-in per profile via `identity`.
    if (profile.identity?.from && profile.identity?.to) {
      normalizeExportIdentity(tmpDir, profile.identity.from, profile.identity.to);
    }

    // Secret-scan the assembled mirror BEFORE it becomes a commit. The mirror commit is made in a
    // fresh `git init` repo that inherits no hooks, and its bytes are derived (transforms,
    // identity normalization), so this is the only place the artifact that ships can be scanned.
    // Throws (→ catch → ok:false, finally removes tmpDir and the report) on anything but clean.
    // Private-terms check BEFORE the secret scan: the secret scan's refusal names each finding's
    // file path, so a path holding a private term must be refused here first. Spawns nothing.
    if (privateTerms) {
      scanMirrorForPrivateTerms(tmpDir, privateTerms, { listPath: profile.privateTerms, message });
    }
    scanMirrorForSecrets(projectRoot, tmpDir, reportPath, env);

    // Initialize git in tmp directory. Every result is checked: a failed step never reaches the push.
    // The snapshot commit runs unsigned so a signing passphrase prompt cannot block it.
    runGitStep("git init", ["init"], { cwd: tmpDir, env, timeout: GIT_LOCAL_TIMEOUT_MS });
    runGitStep("git add", ["add", "-A"], { cwd: tmpDir, env, timeout: GIT_SNAPSHOT_TIMEOUT_MS });
    runGitStep("git commit", ["commit", "--no-gpg-sign", "-m", message], {
      cwd: tmpDir,
      env,
      timeout: GIT_SNAPSHOT_TIMEOUT_MS,
    });

    // Add remote and push
    let mirrorUrl = remoteConfig?.url;
    if (!mirrorUrl) {
      const urlResult = runGitStep("git remote get-url", ["remote", "get-url", remote], {
        cwd: projectRoot,
        env,
        timeout: GIT_CONFIG_TIMEOUT_MS,
      });
      mirrorUrl = String(urlResult.stdout || "").trim();
      if (!mirrorUrl) {
        throw new PublishStepError(
          "git_remote_get_url_failed",
          `git remote get-url returned no URL for "${remote}". Nothing was pushed; set the remote's URL, then retry.`
        );
      }
    }
    runGitStep("git remote add", ["remote", "add", "target", mirrorUrl], {
      cwd: tmpDir,
      env,
      timeout: GIT_CONFIG_TIMEOUT_MS,
    });

    // A person at a terminal may be answering a prompt, so only a non-interactive push is limited.
    const pushResult = spawnSync(
      "git",
      ["push", "-f", "target", `HEAD:${branch}`],
      {
        cwd: tmpDir,
        encoding: "utf-8",
        maxBuffer: SPAWN_MAX_BUFFER,
        ...(interactive ? {} : { timeout: MIRROR_PUSH_TIMEOUT_MS }),
        ...envOption(env),
      }
    );

    if (spawnFailed(pushResult)) {
      throw classifyPushFailure(pushResult);
    }

    collector.emit("publish.success", options.projectId || "unknown", {
      remote,
      branch,
      profile: profileName,
    });
    
    return {
      ok: true,
      remote,
      branch,
      profile: profileName,
      excludePatterns: profile.exclude || [],
      includePatterns: profile.include || [],
      message: `Published to ${remote}/${branch} using profile "${profileName}"`,
    };
    
  } catch (err) {
    collector.emit("publish.failed", options.projectId || "unknown", {
      error: err.message,
    });
    return { ok: false, ...(err.reason ? { reason: err.reason } : {}), error: err.message };

  } finally {
    // Cleanup
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true });
    }
    fs.rmSync(reportPath, { force: true });
  }
}

/**
 * List available profiles
 */
export function listProfiles(projectRoot) {
  const config = loadPublishProfiles(projectRoot);
  return Object.entries(config.profiles || {}).map(([name, profile]) => ({
    name,
    description: profile.description,
    excludeCount: profile.exclude?.length || 0,
    includeCount: profile.include?.length || 0,
  }));
}

/**
 * List configured remotes with their profiles
 */
export function listRemotes(projectRoot) {
  const config = loadPublishProfiles(projectRoot);
  return Object.entries(config.remotes || {}).map(([name, remote]) => ({
    name,
    url: remote.url,
    profile: remote.profile,
    branch: remote.branch || "main",
    // Honest reporting (ARCH D3): a disarmed mirror must not be displayed as if it were armed.
    // Projected raw — `undefined` when absent, so an armed remote reads exactly as before, and
    // a malformed value is visible rather than coerced. listRemotes does NOT validate.
    enabled: remote.enabled,
  }));
}