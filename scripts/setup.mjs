#!/usr/bin/env node
/**
 * `npm run setup` — turnkey onboarding for a fresh rks clone.
 *
 * After `npm install`, this single command makes the first editor-chat productive
 * with zero further CLI thinking:
 *   1. create .env from .env.example and capture your Anthropic API key
 *   2. create .mcp.json from .mcp.json.example (wires the rks/rks-gov MCP servers)
 *   3. link the `routekit` CLI (npm run dev:link) and register this project in the
 *      local rks registry (routekit project attach) so rag/rks commands can resolve it
 *   4. build the knowledge graph (routekit rag init + rag embed) so the agent is
 *      grounded on first chat — you never have to invoke RAG yourself
 *
 * Idempotent: it never clobbers an existing .env, an existing non-empty API key, or
 * an existing .mcp.json. Re-running is always safe.
 *
 * Structure: the pure file logic (ensureEnv / ensureMcpJson / readProjectId) is
 * exported and side-effect-free so it can be unit-tested in a temp dir. The
 * subprocess steps (dev:link, rag init/embed) run through an INJECTABLE runner so
 * tests can assert intent without spawning anything.
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync, renameSync, unlinkSync, openSync, closeSync, fstatSync, fchmodSync, lstatSync, statSync, realpathSync, constants as fsConstants } from "node:fs";
import { basename, dirname, join, relative, isAbsolute, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { spawnSync } from "node:child_process";

const ANTHROPIC_KEY_SET = /^\s*ANTHROPIC_API_KEY=\S/m;
const ANTHROPIC_KEY_LINE = /^\s*ANTHROPIC_API_KEY=.*$/m;
const OPENAI_KEY_SET = /^\s*OPENAI_API_KEY=\S/m;
// backlog.feat.routekit-dispatch-headless §5a: the per-machine owner actor for `routekit dispatch`.
const DISPATCH_USER_ACTOR_KEY = "RKS_DISPATCH_USER_ACTOR";
const DISPATCH_USER_ACTOR_SET = /^\s*(?:export\s+)?RKS_DISPATCH_USER_ACTOR=[ \t]*(\S[^\r\n]*?)[ \t]*$/m;
const DISPATCH_ACTOR_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Create/preserve .env. Pure + testable — never spawns.
 * @param root project root
 * @param key  API key to write when CREATING from template (interactive path); null/undefined = no key
 * Returns { hasKey, action }. If .env already exists it is preserved BYTE-FOR-BYTE.
 */
export function ensureEnv(root, { key = null, log = () => {} } = {}) {
  const envPath = join(root, ".env");
  if (existsSync(envPath)) {
    const content = readFileSync(envPath, "utf8");
    const hasKey = ANTHROPIC_KEY_SET.test(content) || OPENAI_KEY_SET.test(content);
    log(
      hasKey
        ? "✓ .env already configured — keeping it."
        : "✓ .env exists but has no API key — add ANTHROPIC_API_KEY to it.",
    );
    return { hasKey, action: "preserved" }; // do not touch an existing .env
  }
  copyFileSync(join(root, ".env.example"), envPath);
  if (key) {
    const withKey = readFileSync(envPath, "utf8").replace(ANTHROPIC_KEY_LINE, `ANTHROPIC_API_KEY=${key}`);
    writeFileSync(envPath, withKey);
    log("✓ Created .env with your Anthropic key.");
    return { hasKey: true, action: "created-with-key" };
  }
  log("✓ Created .env from template. → set ANTHROPIC_API_KEY in .env");
  return { hasKey: false, action: "created-no-key" };
}

/** Create/preserve .mcp.json from the template. Pure + testable. */
export function ensureMcpJson(root, { log = () => {} } = {}) {
  const mcpPath = join(root, ".mcp.json");
  if (existsSync(mcpPath)) {
    log("✓ .mcp.json already present — keeping it.");
    return { action: "preserved" };
  }
  copyFileSync(join(root, ".mcp.json.example"), mcpPath);
  log("✓ Created .mcp.json from template.");
  return { action: "created" };
}

/**
 * backlog.feat.routekit-dispatch-headless §5a — provision the per-machine dispatch owner actor.
 * Pure + testable — never prompts, never spawns.
 *
 *  - RKS_DISPATCH_USER_ACTOR is set in `env` (the shell environment) → nothing is written; routekit
 *    dispatch uses the environment value first; returns { action: "preserved", actor: <env value> }.
 *  - the per-user config file userActorConfigPath(env) already holds a valid userActor → nothing is
 *    written, even when a different `actor` is supplied; returns { action: "preserved", actor: <existing> }.
 *  - a valid supplied actor (^[A-Za-z0-9._-]+$) and an existing per-user config directory → writes
 *    {"userActor": "<actor>"} to that file (directory mode 0700, set through a handle on the checked
 *    directory, and file mode 0600, also when either already existed: the content goes to a fresh temp
 *    file in that directory, which is renamed over the target); returns { action: "written", actor }.
 *    A failure to open, chmod, write or rename, or a location or identity check that refuses, returns
 *    { action: "invalid", actor: null } (backlog.fix.setup-actor-dir-never-created-inside-repo; the exact
 *    guarantee and its residual window are stated at the write path below).
 *  - a valid supplied actor and a per-user config directory that does not exist → nothing is created:
 *    setup never creates that directory or any directory above it. One warning carries the mkdir command
 *    for the user to run; returns { action: "invalid", actor: null }. A symlink at the directory itself,
 *    live or dangling, is refused the same way, without following it.
 *  - when a refusal may have left a file setup created (a temp file it could not verify or remove, or a
 *    dispatch.json renamed into place and then refused), the result also carries leftoverPath, the path
 *    the file was last seen at: { action: "invalid", actor: null, leftoverPath }. Every other result has
 *    no leftoverPath key. runSetup repeats that path in one warning before it finishes.
 *  - null / empty actor → nothing written; returns { action: "unset", actor: null }.
 *  - an invalid actor, an invalid stored userActor, no resolvable config directory (no absolute
 *    XDG_CONFIG_HOME, HOME or USERPROFILE in env), or a config file readUserActorConfig refuses
 *    (inside the repository, unreadable, malformed) → nothing written, a warning is logged; returns
 *    { action: "invalid", actor: null }.
 *  - `reader` (the object loadDispatchActorReader returns) is missing or lacks userActorConfigPath or
 *    readUserActorConfig → nothing written, one warning is logged; returns { action: "invalid", actor: null },
 *    also when the env key or the per-user file names an actor (fail closed: dispatch.js could not be loaded).
 *
 * The project .env is never written or read for the actor (backlog.fix.dispatch-user-actor-not-from-project-env):
 * a project's files are writable by agents. A RKS_DISPATCH_USER_ACTOR line left in .env is reported
 * as ignored and is NOT copied to the per-user file. No default is derived from git config or $USER.
 */
export function ensureDispatchUserActor(root, { actor = null, log = () => {}, env = process.env, reader = null } = {}) {
  warnIgnoredDotenvActor(root, log);
  if (!isDispatchActorReader(reader)) {
    log(`⚠️  Could not load the dispatch actor reader (packages/cli/src/cli/dispatch.js under ${root}) — dispatch user actor not written.`);
    return { action: "invalid", actor: null };
  }
  const fromEnv = env && typeof env[DISPATCH_USER_ACTOR_KEY] === "string" ? env[DISPATCH_USER_ACTOR_KEY].trim() : "";
  if (fromEnv) {
    log(`✓ ${DISPATCH_USER_ACTOR_KEY} is set in the shell environment — routekit dispatch uses it; nothing written.`);
    return { action: "preserved", actor: fromEnv };
  }
  const configPath = reader.userActorConfigPath(env);
  let existing = "";
  try {
    existing = reader.readUserActorConfig({ projectRoot: root, env }).value;
  } catch (err) {
    log(`⚠️  ${err?.message || err} — dispatch user actor not written.`);
    return { action: "invalid", actor: null };
  }
  if (existing && !DISPATCH_ACTOR_PATTERN.test(existing)) {
    log(`⚠️  userActor in ${configPath} is not a valid dispatch actor (allowed: letters, digits, . _ -) — fix or remove it.`);
    return { action: "invalid", actor: null };
  }
  if (existing) {
    log(`✓ dispatch user actor already set in ${configPath} — keeping it.`);
    return { action: "preserved", actor: existing };
  }
  const supplied = typeof actor === "string" ? actor.trim() : "";
  if (!supplied) {
    log(
      `→ No rks dispatch actor set. To let \`routekit dispatch --actor <name>\` act as you, export\n` +
        `     ${DISPATCH_USER_ACTOR_KEY}=<name> in your shell, or put {"userActor": "<name>"} in\n` +
        `     ${configPath ?? "~/.config/routekit/dispatch.json"} (or re-run \`npm run setup\` in a terminal).`,
    );
    return { action: "unset", actor: null };
  }
  if (!DISPATCH_ACTOR_PATTERN.test(supplied)) {
    log("⚠️  The supplied name is not a valid dispatch actor (allowed: letters, digits, . _ -) — not written.");
    return { action: "invalid", actor: null };
  }
  if (!configPath) {
    log("⚠️  No per-user config directory (set HOME or XDG_CONFIG_HOME) — dispatch user actor not written.");
    return { action: "invalid", actor: null };
  }
  // backlog.fix.setup-actor-dir-never-created-inside-repo: what this write path guarantees, exactly.
  //  - Setup never creates the per-user config directory or any directory above it. A missing directory
  //    is refused, and the mkdir command for the user to run is logged.
  //  - An existing directory is opened without following a symlink at its last segment
  //    (O_DIRECTORY | O_NOFOLLOW); a symlink there, live or dangling, is refused. The handle is used only
  //    after the location is re-checked and the directory at the location's real path, which must lie
  //    outside the repository's real path, has the handle's device and inode. Its mode is set to 0700
  //    through the handle (fchmodSync), so the chmod reaches only that checked directory.
  //  - The content goes to a fresh temp file opened O_CREAT | O_EXCL | O_NOFOLLOW at mode 0600 (a file or
  //    symlink already at the temp path is refused, never followed); its mode is set through its handle,
  //    and it is renamed over the target, so the target never holds the new content at a wider mode.
  //  - Residual window, not closed: Node has no openat or renameat, so the temp-file create and the rename
  //    still resolve the directory's path when they run. A swap in that window can place the file
  //    elsewhere, inside the repository included. The location, the directory's identity and the file's
  //    identity are re-checked after the create and after the rename; a mismatch is refused and the path
  //    is logged. It is detected, not prevented, and nothing is removed through a path whose identity
  //    was not just re-checked.
  const dir = dirname(configPath);
  const tmpPath = join(dir, `.${basename(configPath)}.${process.pid}.${Date.now()}.tmp`);
  const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW } = fsConstants;
  if (typeof O_DIRECTORY !== "number" || typeof O_NOFOLLOW !== "number") {
    log(`⚠️  This platform cannot open ${dir} without following a symlink — dispatch user actor not written. Put {"userActor": "<name>"} in ${configPath} yourself.`);
    return { action: "invalid", actor: null };
  }
  let dirFd;
  try {
    dirFd = openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (err) {
    if (err?.code === "ENOENT") {
      log(`⚠️  ${dir} does not exist, and setup never creates it — dispatch user actor not written. Create it with: mkdir -p -m 700 ${shellSingleQuote(dir)} — then re-run npm run setup.`);
    } else {
      log(`⚠️  ${dir} could not be opened as a directory without following a symlink (${err?.code || err}) — dispatch user actor not written.`);
    }
    return { action: "invalid", actor: null };
  }
  let tmpFd = null;
  let tmpId = null;
  let tmpCreated = false;
  let renamed = false;
  try {
    // Re-check the location now that the directory is open: refused inside the repository.
    reader.readUserActorConfig({ projectRoot: root, env });
    const dirId = fstatSync(dirFd);
    assertOpenedDirOutsideRepo(root, dir, dirId);
    fchmodSync(dirFd, 0o700);
    tmpFd = openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    tmpCreated = true;
    tmpId = fstatSync(tmpFd);
    writeFileSync(tmpFd, `${JSON.stringify({ userActor: supplied }, null, 2)}\n`);
    fchmodSync(tmpFd, 0o600);
    // Clear the handle before closing it: Linux releases a descriptor even when close reports an error, so
    // the catch must not close the same number again (it may already name another open file).
    const fd = tmpFd;
    tmpFd = null;
    closeSync(fd);
    // Re-check before the rename: the location, the opened directory, and the temp file at its path.
    reader.readUserActorConfig({ projectRoot: root, env });
    assertOpenedDirOutsideRepo(root, dir, dirId);
    if (!sameInode(tmpPath, tmpId)) throw new Error(`${tmpPath} is no longer the temp file setup created.`);
    renameSync(tmpPath, configPath);
    tmpCreated = false;
    renamed = true;
    // Re-check after the rename: the location, the opened directory, and the written file at configPath.
    reader.readUserActorConfig({ projectRoot: root, env });
    assertOpenedDirOutsideRepo(root, dir, dirId);
    if (!sameInode(configPath, tmpId)) throw new Error(`${configPath} is not the file setup wrote.`);
    closeQuietly(dirFd);
  } catch (err) {
    closeQuietly(tmpFd);
    closeQuietly(dirFd);
    // R9: the path of a file this call may have left behind, returned so a caller can report it.
    let leftoverPath = null;
    if (tmpCreated) {
      // Removed only while the temp path still names the file this call created (same device and inode).
      let removed = false;
      if (tmpId && sameInode(tmpPath, tmpId)) {
        try {
          unlinkSync(tmpPath);
          removed = true;
        } catch {
          removed = false;
        }
      }
      if (!removed) {
        log(`⚠️  Could not remove the temp file setup created as ${tmpPath} (its location changed during setup or the unlink failed) — find it and remove it by hand.`);
        leftoverPath = tmpPath;
      }
    }
    if (renamed) {
      log(`⚠️  The dispatch user actor file was renamed to ${configPath}, but a check after the rename refused it — check where it landed and remove it if it is not in your per-user config directory.`);
      leftoverPath = configPath;
    }
    log(`⚠️  ${err?.message || err} — dispatch user actor not written.`);
    return leftoverPath ? { action: "invalid", actor: null, leftoverPath } : { action: "invalid", actor: null };
  }
  log(`✓ Set dispatch user actor in ${configPath} (per-user; outside the repository).`);
  return { action: "written", actor: supplied };
}

/**
 * backlog.fix.dispatch-user-actor-not-from-project-env: routekit dispatch no longer reads the owner's
 * actor from the project .env. Report a leftover line so the owner knows it is ignored. The value is
 * neither logged nor copied: the .env is agent-writable, so its content is not evidence of the owner.
 */
function warnIgnoredDotenvActor(root, log) {
  const envPath = join(root, ".env");
  if (!existsSync(envPath)) return;
  if (DISPATCH_USER_ACTOR_SET.test(readFileSync(envPath, "utf8"))) {
    log(
      `⚠️  ${DISPATCH_USER_ACTOR_KEY} in ${envPath} is ignored: routekit dispatch takes the owner's actor only from ` +
        "the shell environment or the per-user config file. Remove the line from .env.",
    );
  }
}

/**
 * backlog.fix.setup-actor-dir-never-created-inside-repo: throws unless dir's real path lies outside root's
 * real path and the directory there now has dirId's device and inode (dirId is the fstat of the handle
 * ensureDispatchUserActor opened without following a symlink).
 */
function assertOpenedDirOutsideRepo(root, dir, dirId) {
  const realDir = realpathSync(dir);
  const rel = relative(realpathSync(root), realDir);
  if (rel === "" || (rel.split(sep)[0] !== ".." && !isAbsolute(rel))) {
    throw new Error(`${dir} resolves inside the repository; the per-user config directory must be outside it.`);
  }
  const now = statSync(realDir);
  if (now.dev !== dirId.dev || now.ino !== dirId.ino) {
    throw new Error(`${dir} is no longer the directory setup opened; it changed during setup.`);
  }
}

/** True when p, not following a symlink at its last segment, names the file with id's device and inode. */
function sameInode(p, id) {
  try {
    const s = lstatSync(p);
    return s.dev === id.dev && s.ino === id.ino;
  } catch {
    return false;
  }
}

/** Close fd when it is a number. A close error is ignored: the call is already refusing or has finished. */
function closeQuietly(fd) {
  if (typeof fd !== "number") return;
  try {
    closeSync(fd);
  } catch {
    // nothing is written through this handle after this point
  }
}

/** POSIX single-quoted form of s, for a command the user copies into a shell. */
function shellSingleQuote(s) {
  return "'" + String(s).split("'").join("'\\''") + "'";
}

/** True when reader carries the two functions setup needs from dispatch.js. */
function isDispatchActorReader(reader) {
  return (
    Boolean(reader) &&
    typeof reader.userActorConfigPath === "function" &&
    typeof reader.readUserActorConfig === "function"
  );
}

/**
 * Load userActorConfigPath and readUserActorConfig from <root>/packages/cli/src/cli/dispatch.js at call
 * time (backlog.fix.dispatch-user-actor-not-from-project-env). Resolved against `root`, not by a static
 * relative import, for the reason given at checkCloneHealth: setup.mjs is copied and identity-rewritten
 * by publish.mjs (and by the test that guards that rewrite), so a `../packages/…` import breaks the
 * moment the file moves. Returns null when the module cannot be loaded or lacks either function;
 * callers fail closed (no actor is written and none counts as set).
 */
export async function loadDispatchActorReader(root) {
  try {
    const mod = await import(pathToFileURL(join(root, "packages", "cli", "src", "cli", "dispatch.js")).href);
    const reader = { userActorConfigPath: mod.userActorConfigPath, readUserActorConfig: mod.readUserActorConfig };
    return isDispatchActorReader(reader) ? reader : null;
  } catch {
    return null;
  }
}

/**
 * True when the owner's dispatch actor is set outside the repository: in env, or in the per-user config
 * file. False when no dispatch actor reader was loaded (fail closed).
 */
function hasDispatchUserActor(root, env = process.env, reader = null) {
  if (!isDispatchActorReader(reader)) return false;
  const fromEnv = env && typeof env[DISPATCH_USER_ACTOR_KEY] === "string" ? env[DISPATCH_USER_ACTOR_KEY].trim() : "";
  if (fromEnv) return true;
  try {
    return Boolean(reader.readUserActorConfig({ projectRoot: root, env }).value);
  } catch {
    return false;
  }
}

/** Read the projectId from .rks/project.json (falls back to routekit-shell). */
export function readProjectId(root) {
  try {
    return JSON.parse(readFileSync(join(root, ".rks", "project.json"), "utf8")).id || "routekit-shell";
  } catch {
    return "routekit-shell";
  }
}

/**
 * Default runner — real subprocess. Throws on non-zero exit.
 *
 * `timeout` is per-call (default 600000ms / 10min — the protective cap for the fast
 * steps). Pass `timeout: 0` to disable the cap for genuinely long steps (the cold-clone
 * RAG embed): a fixed cap there fired mid-embed and — because spawnSync SIGTERMs only its
 * direct child, not the process group — orphaned the grandchild embedder (it reparented to
 * PID 1 and kept running, holding the TTY) while setup reported a false ETIMEDOUT failure.
 * Untiming the embed makes setup block until it truly completes, so nothing orphans.
 */
export function defaultRunner(cmd, args, { cwd, timeout = 600000 }) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", timeout });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`\`${cmd} ${args.join(" ")}\` exited with ${r.status}`);
  return r;
}

/** Captured git reader — returns { stdout, status } and NEVER throws. Separate from the
 *  stdio:"inherit" runner (which cannot capture output). Used for read-only git queries. */
function defaultGitCapture(args, { cwd }) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30000 });
  return { stdout: r.stdout || "", status: r.status ?? 1 };
}

/**
 * Decide whether to disable push to `origin` on a fresh clone. Pure + exported for tests.
 * Private shell repo names end with `-core` (…/routekit-shell) → KEEP push.
 * The public mirror (…/routekit-shell) does NOT end with `-core` → DISABLE push (pull-only).
 * NOTE: the bare `-core` literal is deliberately NOT the contiguous string
 * `routekit-shell`, so publish.mjs's identity rewrite (which turns `routekit-shell`
 * → `routekit-shell` in the shipped public setup.mjs) leaves this `.endsWith("-core")` check
 * intact — the public artifact behaves identically to the dev tree.
 */
export function shouldDisablePush(originUrl) {
  if (!originUrl) return false;
  const repoPath = String(originUrl).trim().replace(/\.git$/, "");
  return !repoPath.endsWith("-core");
}

/** Interactive key prompt (real). Returns the trimmed key, or null if skipped. */
function defaultPromptKey() {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question("Paste your Anthropic API key (sk-ant-…), or press Enter to skip: ", (answer) => {
      rl.close();
      resolve((answer || "").trim() || null);
    });
  });
}

/** Interactive dispatch-actor prompt (real). Returns the trimmed name, or null if skipped. */
function defaultPromptActor() {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question("Your rks dispatch actor name (used by `routekit dispatch --actor`), or press Enter to skip: ", (answer) => {
      rl.close();
      resolve((answer || "").trim() || null);
    });
  });
}

/**
 * backlog.fix.setup-preserve-detached-head-pin
 *
 * THE single detached-HEAD detection in this file. Both the land-on-staging guard in runSetup() and
 * the health gate in checkCloneHealth() route through it, so the two can never disagree about what
 * "detached" means.
 *
 * `rev-parse --abbrev-ref HEAD` EXITS 0 when HEAD is detached and returns the literal string
 * "HEAD" — which is precisely why every truthiness- and status-based check in this codebase read a
 * detached clone as healthy. Compare the trimmed VALUE; never the exit status.
 */
export function isDetachedHead(gitCapture, root) {
  const branch = (gitCapture(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root })?.stdout || "").trim();
  return branch === "HEAD";
}

/** The ref a detached clone is sitting on, for operator-facing messages. Never returns empty. */
function describeDetachedRef(gitCapture, root) {
  const described = (gitCapture(["describe", "--tags", "--always"], { cwd: root })?.stdout || "").trim();
  return described || "an unnamed commit";
}

/**
 * Orchestrate onboarding. All side-effects are injectable for testing:
 *  - promptKey(): only called when .env is ABSENT and we're interactive
 *  - promptActor(): only called when interactive AND no dispatch user actor is set outside the
 *    repository (RKS_DISPATCH_USER_ACTOR in userEnv, or "userActor" in the per-user config file);
 *    when the dispatch actor reader could not be loaded the actor counts as not set
 *  - runner(cmd, args, {cwd}): records/executes the dev:link + rag steps
 */
export async function runSetup({
  root = process.cwd(),
  promptKey = defaultPromptKey,
  promptActor = defaultPromptActor,
  runner = defaultRunner,
  gitCapture = defaultGitCapture,
  log = console.log,
  // Warnings go through their own channel so the health gate below cannot be mistaken for progress
  // chatter — the whole failure this guards against was a problem that never announced itself.
  warn = (msg) => log(`\n⚠️  ${msg}`),
  isTTY = Boolean(process.stdin.isTTY),
  // backlog.fix.dispatch-user-actor-not-from-project-env: the env the per-user config path is resolved
  // from (XDG_CONFIG_HOME, HOME, USERPROFILE) and the env actor is read from; injectable for tests.
  userEnv = process.env,
  // Loads userActorConfigPath and readUserActorConfig from <root>/packages/cli/src/cli/dispatch.js at
  // call time; injectable for tests whose root is a temp dir. A null result or a throw fails closed.
  loadDispatchReader = loadDispatchActorReader,
} = {}) {
  const creatingEnv = !existsSync(join(root, ".env"));
  const key = creatingEnv && isTTY ? await promptKey() : null;

  const env = ensureEnv(root, { key, log });
  const mcp = ensureMcpJson(root, { log });

  // backlog.fix.dispatch-user-actor-not-from-project-env: the owner's dispatch actor goes to the
  // per-user config outside the repository, never to the project .env.
  let dispatchReader = null;
  try {
    dispatchReader = await loadDispatchReader(root);
  } catch {
    dispatchReader = null; // fail closed: the actor counts as not set and nothing is written
  }
  const actor = isTTY && !hasDispatchUserActor(root, userEnv, dispatchReader) ? await promptActor() : null;
  const dispatchActor = ensureDispatchUserActor(root, { actor, log, env: userEnv, reader: dispatchReader });

  if (!env.hasKey) {
    // Warn-only gate: the entire spawn phase below (dev:link, add-existing, rag init/embed, git
    // posture, health check) is KEY-FREE — none of it consumes the API key. The credential is
    // only genuinely required later, at MCP server boot. So build the knowledge graph now
    // regardless, and warn that LLM-backed tools will need a key before the first chat, rather
    // than skipping the work that never needed one. (No early return.)
    warn(
      "No API key set yet — building the knowledge graph anyway; RAG indexing is key-free.\n" +
        "     You can rebuild the index any time with `npm run rag:embed` — no key required.\n" +
        "     LLM-backed agent tools and the rks MCP server DO need a credential: add\n" +
        "     ANTHROPIC_API_KEY=sk-ant-… (or OPENAI_API_KEY) to .env before your first chat.",
    );
  }

  const projectId = readProjectId(root);
  log("\nLinking the routekit CLI, registering the project, and building the knowledge graph…");
  runner("npm", ["run", "dev:link"], { cwd: root });
  // Register this clone in the local rks registry (projects/index.jsonl) BEFORE rag init.
  // The registry is gitignored, so a fresh clone has no entry and `rag init` would fail with
  // "Project not found". Use `add-existing` — a pure registry upsert (idempotent, safe to
  // re-run). NOT `attach`: on a self-hosting clone (projectRoot === shellRoot) attach's
  // ensureGovernorArtifacts self-copies .claude/skills/<name> onto itself and ENOENTs after
  // it rm's the source. `add-existing` writes only {id, root, path} — all rag init needs.
  runner("routekit", ["project", "add-existing", "--id", projectId, "--stack", "routekit-shell", "--path", root], { cwd: root });
  runner("routekit", ["rag", "init", projectId], { cwd: root });
  // No timeout: a cold first clone downloads the ONNX model, creates the LanceDB table, and
  // embeds the whole repo from scratch, which can exceed the 10-min cap the fast steps keep.
  // A cap here fired mid-embed and orphaned the embedder (see defaultRunner). Block until done.
  runner("routekit", ["rag", "embed", projectId], { cwd: root, timeout: 0 });

  // --- git posture: land the clone on local `staging`, and pull-only the public mirror ---
  // Read-only queries use the captured reader (defaultRunner is stdio:"inherit" and cannot
  // capture output); mutations go through the recorded runner. Non-destructive: a dirty
  // tree or a missing origin/staging degrades to guidance rather than a data-loss reset.
  const originUrl = gitCapture(["remote", "get-url", "origin"], { cwd: root }).stdout.trim();
  if (originUrl && shouldDisablePush(originUrl)) {
    runner("git", ["remote", "set-url", "--push", "origin", "no_push"], { cwd: root });
    log("✓ Disabled push to the public mirror (pull-only). Re-enable with: git remote set-url --push origin <url>");
  }
  const dirty = gitCapture(["status", "--porcelain"], { cwd: root }).stdout.trim();
  const hasRemoteStaging = gitCapture(["ls-remote", "--heads", "origin", "staging"], { cwd: root }).stdout.trim();
  // backlog.fix.setup-preserve-detached-head-pin: this guard is FIRST, ahead of the origin/staging
  // and dirty checks, because a detached HEAD is a DELIBERATE state — the README's own "pin to a tag
  // for stability" advice puts you in it — and the advice we owe the operator is the same whether or
  // not origin/staging exists. Running it after the !hasRemoteStaging arm would swallow the pin
  // notice on a mirror clone, which is exactly the machine most likely to be tag-pinned.
  const detached = isDetachedHead(gitCapture, root);
  if (detached) {
    warn(
      `HEAD is detached (at ${describeDetachedRef(gitCapture, root)}) — setup deliberately did NOT switch\n` +
        "     you to the staging branch. Pinning to a tag detaches HEAD, and switching would silently\n" +
        "     discard that pin. Nothing here is broken; you are on the ref you asked for.\n" +
        "     To move onto the working branch yourself:\n" +
        `       ${landOnStagingCommand({ hasRemoteStaging: Boolean(hasRemoteStaging) })}`,
    );
  } else if (!hasRemoteStaging) {
    log("→ origin/staging not found — staying on the current branch.");
  } else if (dirty) {
    // backlog.fix.shell-self-sync-skill-wipe-health-gate: this used to read as a neutral aside, and
    // it is not one — it means setup did NOT land you on a working branch, and if you were pinned to
    // a tag you are still on a detached HEAD. On the UAT box the tree was dirty *because* the skills
    // had been deleted, so the one signal that could have surfaced the problem was itself suppressed
    // by it. Say plainly what did not happen.
    warn(
      "Uncommitted changes present — setup did NOT switch you to the staging branch.\n" +
        "     You are still on whatever ref you started on. To land on the working branch:\n" +
        `       git stash && ${landOnStagingCommand({ hasRemoteStaging: Boolean(hasRemoteStaging) })}`,
    );
  } else {
    runner("git", ["fetch", "origin", "staging"], { cwd: root });
    runner("git", ["checkout", "-B", "staging", "--track", "origin/staging"], { cwd: root });
    log("✓ Checked out local staging (the working branch).");
  }

  // --- health gate: the two things that were silently broken on the clean-machine UAT box ---
  const health = await checkCloneHealth(root, {
    gitCapture,
    runner,
    log,
    warn,
    hasRemoteStaging: Boolean(hasRemoteStaging),
    // The guard above already reported the pin. The health gate must still DETECT and REPORT it in
    // its return value (that is what proves the detection was hoisted, not moved) — it just should
    // not say the same thing to the operator twice.
    detachedAlreadyReported: detached,
  });

  // backlog.fix.setup-actor-dir-never-created-inside-repo (R9): a file setup created and could not verify or
  // remove was logged before the spawn phase above, whose output can push that line out of view. Repeat it.
  if (dispatchActor?.leftoverPath) {
    warn(
      `Setup may have left a dispatch user actor file it could not verify or remove, last seen at ${dispatchActor.leftoverPath}.\n` +
        "     Check where it is and remove it by hand if it is not your per-user config file; it may hold your actor name.",
    );
  }
  log(
    `\n✅ Setup complete. Next steps:\n` +
      `   1. Reload your editor window so the rks MCP server picks up the new config.\n` +
      `   2. Verify the server is connected — run \`/mcp\` and confirm \`rks\` shows connected.\n` +
      `   3. Ask the chat to run \`rks_preflight\` to confirm the workspace is healthy.\n` +
      `   4. Then start: \`/rks-onboard\` (guided first run) or \`/po "build me …"\`.`,
  );
  return { ok: true, ranSpawns: true, env, mcp, projectId, health, dispatchActor };
}

/**
 * backlog.fix.shell-self-sync-skill-wipe-health-gate
 *
 * Two failures survived a whole clean-machine UAT round because nothing ever looked for them:
 *
 *   1. All 17 distributable skills were gone. `npm run setup` did not restore them (it does not
 *      touch .claude/skills), `rks_preflight` reported 7/7 green, and rks routed nothing.
 *   2. HEAD was detached — the state the README's own "pin to a tag for stability" advice puts you
 *      in — and setup's land-on-staging step is skipped whenever the tree is dirty, which it was,
 *      *because of* (1).
 *
 * Skills heal FROM GIT, never from `routekit project sync`. That is not a stylistic preference: a
 * self-targeted sync is what DELETED them, so "repair by syncing" is a loop that re-breaks what it
 * just fixed. The skills are tracked, so `git checkout HEAD -- .claude/skills` is the honest restore
 * — and it works on a detached HEAD and a dirty tree, which is exactly the state this runs in.
 */
/**
 * backlog.fix.clean-machine-honesty: the command that actually WORKS on the clone you are standing in.
 *
 * v0.27.2's health gate told a detached user to run:
 *     git checkout -B staging --track origin/staging
 * On a PUBLIC MIRROR clone that fails outright —
 *     fatal: 'origin/staging' is not a commit and a branch 'staging' cannot be created from it
 * — because the mirror publishes only `origin/main` and tags. `staging` is a -core branch and is not
 * mirrored, so there is no `origin/staging` to track.
 *
 * So the fix that DETECTED the problem prescribed a cure that fails in the exact environment it was
 * most likely to run in: a fresh clone of the public mirror. That is worse than saying nothing —
 * a user who follows the instructions gets an error and no idea which half to distrust.
 *
 * setup already knows both facts (it probes for origin/staging, and it disables push on a mirror);
 * the warning just wasn't asking.
 */
export function landOnStagingCommand({ hasRemoteStaging }) {
  return hasRemoteStaging
    ? "git checkout -B staging --track origin/staging"
    : "git checkout -B staging";
}

export async function checkCloneHealth(root, { gitCapture, runner, log, warn, hasRemoteStaging, detachedAlreadyReported = false }) {
  const result = { detachedHead: false, missingSkills: [], notDistributedSkills: [], healed: false };

  // Detection routes through isDetachedHead() — the single implementation shared with runSetup()'s
  // land-on-staging guard, so the guard and the health gate can never disagree.
  if (isDetachedHead(gitCapture, root)) {
    result.detachedHead = true;
    if (!detachedAlreadyReported) {
      warn(
        `HEAD is DETACHED (at ${describeDetachedRef(gitCapture, root)}).\n` +
          "     You are on a commit, not a branch — anything you commit here belongs to no branch and\n" +
          "     is easy to lose. Pinning to a tag does this; it is fine for running rks, but you cannot\n" +
          "     develop from it. To land on the working branch:\n" +
          `       ${landOnStagingCommand({ hasRemoteStaging: Boolean(hasRemoteStaging) })}`,
      );
    }
  }

  // Resolved against `root` at call time rather than by a static relative import: setup.mjs is
  // copied and identity-rewritten by publish.mjs (and by the test that guards that rewrite), so a
  // `../packages/…` import breaks the moment the file moves. Still ONE list — this is the same
  // reader every other caller uses, just located honestly. A clone that cannot provide it is not a
  // shell we can check; say so rather than crashing setup over a health check.
  let loadSkillsManifest, findMissingSkills, partitionMissingSkills;
  try {
    ({ loadSkillsManifest, findMissingSkills, partitionMissingSkills } = await import(
      pathToFileURL(join(root, "packages", "mcp-rks", "src", "shared", "skills-manifest.mjs")).href
    ));
  } catch {
    warn("Could not load the skills-manifest reader — skipping the core-skills check.");
    return result;
  }

  const manifest = loadSkillsManifest(root);
  if (!manifest.ok) {
    warn(`Could not read .routekit/skills-manifest.json (${manifest.reason}) — skipping the core-skills check.`);
    return result;
  }
  // Skills excluded from THIS distribution are not missing — they were never here to restore.
  // A published archive drops .claude/skills/whitepaper together with packages/whitepaper, so a
  // clean mirror clone must not be told to run a `git checkout` that silently does nothing.
  // The discriminator is the companion path, so a real skill wipe still reports as missing.
  const { genuinelyMissing, notDistributed } = partitionMissingSkills(
    root,
    manifest.skills,
    manifest.notPublished,
  );
  result.missingSkills = genuinelyMissing;
  result.notDistributedSkills = notDistributed;
  if (genuinelyMissing.length === 0) {
    const distributed = manifest.skills.length - notDistributed.length;
    log(
      `✓ Core skills present (${distributed}/${distributed}).` +
        (notDistributed.length
          ? ` Not part of this distribution: ${notDistributed.join(", ")} — expected, nothing to restore.`
          : ""),
    );
    return result;
  }

  warn(
    `${genuinelyMissing.length} core skill(s) are MISSING from .claude/skills: ${genuinelyMissing.join(", ")}\n` +
      "     Without them rks cannot route work — no /build, no /ship, no /research.\n" +
      "     Restoring them from git…",
  );
  try {
    runner("git", ["checkout", "HEAD", "--", ".claude/skills"], { cwd: root });
    const stillMissing = partitionMissingSkills(
      root,
      manifest.skills,
      manifest.notPublished,
    ).genuinelyMissing;
    result.missingSkills = stillMissing;
    result.healed = stillMissing.length === 0;
    if (result.healed) {
      log("✓ Restored the missing skills from git.");
    } else {
      warn(
        `Restore incomplete — still missing: ${stillMissing.join(", ")}.\n` +
          "     These are not in the current commit. Check out a ref that has them, or re-clone.",
      );
    }
  } catch (err) {
    warn(
      `Could not restore skills from git: ${err?.message || err}\n` +
        "     Restore them by hand: git checkout HEAD -- .claude/skills\n" +
        "     Do NOT use `routekit project sync` — a self-targeted sync is what deletes them.",
    );
  }
  return result;
}

// CLI entry — only when run directly, not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSetup({ root: process.cwd() })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`\n✗ setup failed: ${err.message}`);
      process.exit(1);
    });
}
