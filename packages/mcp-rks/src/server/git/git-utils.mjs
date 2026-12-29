// Shared helpers for git operations — NOT re-exported from barrel.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import yaml from "js-yaml";
import { movePlannerNoteWithStory } from "../../dendron.mjs";

// ── backlog.fix.rungit-repo-root-binding ──────────────────────────────────────────────────────
//
// Second of the two unbound runGit implementations in this codebase (the other is
// packages/mcp-rks/src/utils/git.mjs). Both bound only `cwd`, so git's walk-up meant a
// `projectRoot` that merely sat inside a repository silently operated on the ancestor. THIS one
// is the implementation the destructive `reset --hard origin/<working>` in git-ship.mjs runs
// through — the call that destroyed ~30 unpushed commits on 2026-08-21.
//
// The logic below is deliberately a near-duplicate of the sibling module's rather than a shared
// import: ten test files mock these two modules with partial object literals that do not use
// `importOriginal`, so introducing a new cross-module export would break all ten at once.
// Duplication is the lesser cost, and both copies carry this comment so neither drifts silently.

/** projectRoot -> { dev, ino, realRoot }. */
const _repoRootCache = new Map();

/**
 * ADDITIVE defence in depth — never a substitute for the assertion below.
 * PARENT of projectRoot, because git(1): "It will not exclude the current working directory."
 * `...process.env` because spawnSync's `env` REPLACES rather than merges.
 */
function ceilingEnv(projectRoot) {
  const parent = path.dirname(path.resolve(projectRoot));
  // An empty entry disables the ceiling silently.
  if (!parent || parent === path.resolve(projectRoot)) return { ...process.env };
  return { ...process.env, GIT_CEILING_DIRECTORIES: parent };
}

// ── backlog.fix.rungit-and-backup-git-spawns-unbounded: BOUND EVERY GIT CHILD IN TIME ─────────
//
// An unbounded spawnSync blocks the whole MCP server for as long as git hangs. The bound values and
// the timeout detection below are private to this module and deliberately duplicated in utils/git.mjs
// and exec/backup.mjs, for the same reason as the binding above: a new cross-module export would
// break the partial mocks. A caller recognises a timeout from `timedOut: true` on the thrown Error,
// never from its message text.

/** Commands that reach a remote, run repository hooks, or scale with the size of the tree. */
const SLOW_GIT_SUBCOMMANDS = new Set(["push", "pull", "fetch", "ls-remote", "clone", "commit", "merge", "stash"]);
const GIT_SLOW_TIMEOUT_MS = 300_000;
const GIT_LOCAL_TIMEOUT_MS = 120_000;
const GIT_PROBE_TIMEOUT_MS = 30_000;

function gitTimeoutMs(args) {
  return SLOW_GIT_SUBCOMMANDS.has(args[0]) ? GIT_SLOW_TIMEOUT_MS : GIT_LOCAL_TIMEOUT_MS;
}

/**
 * Throw when the child exceeded its bound. Call it BEFORE reading `status`: a child that handles
 * SIGTERM can still exit with a status. A killed git may have finished its work, so the outcome is
 * reported as unknown, not as failed.
 */
function throwIfTimedOut(result, args, timeoutMs = gitTimeoutMs(args), prefix = "") {
  if (result?.error?.code !== "ETIMEDOUT") return;
  const err = new McpError(
    ErrorCode.InternalError,
    `${prefix}git ${args[0]} timed out after ${timeoutMs}ms; its outcome is unknown`,
  );
  err.timedOut = true;
  err.timeoutMs = timeoutMs;
  throw err;
}

/** Name a child that never exited by itself (spawn error or signal); null when git exited. */
function describeSpawnFailure(result, args) {
  if (result.error) return `git ${args[0]} spawn error: ${result.error.message || String(result.error)}`;
  if (result.signal) return `git ${args[0]} killed by ${result.signal}`;
  return null;
}

/** Throw unless projectRoot IS the top level of the repo git resolves from it. */
function assertRepoRoot(projectRoot) {
  let stat;
  try {
    stat = fs.statSync(projectRoot);
  } catch (err) {
    _repoRootCache.delete(projectRoot);
    throw new McpError(
      ErrorCode.InternalError,
      `git binding failed: projectRoot does not exist or is unreadable: ${projectRoot} (${err.code || err.message})`,
    );
  }

  // dev+ino, not the path string: a directory deleted and recreated within a run reuses the path
  // but not the inode, and a stale entry would re-authorise a different directory.
  const cached = _repoRootCache.get(projectRoot);
  // dev+ino alone is NOT sufficient: deleting a directory and recreating it at the same path
  // commonly REUSES the inode (observed on Linux/CI), so a replaced directory compares equal to
  // the cached one and would be served a stale "this is a repository root" verdict. Re-checking
  // the repo marker is one stat and closes that hole — a path that is no longer a repository
  // falls through to a fresh probe, which refuses it.
  if (cached && cached.dev === stat.dev && cached.ino === stat.ino
    && fs.existsSync(path.join(cached.realRoot, ".git"))) {
    return cached.realRoot;
  }


  const probe = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: projectRoot,
    encoding: "utf8",
    env: ceilingEnv(projectRoot),
    timeout: GIT_PROBE_TIMEOUT_MS,
  });
  throwIfTimedOut(probe, ["rev-parse"], GIT_PROBE_TIMEOUT_MS, `git binding failed: could not check ${projectRoot}: `);

  const raw = (probe.stdout || "").trim();
  if (probe.status !== 0 || !raw) {
    // `!raw` matters: several suites stub spawnSync to return { stdout: '', status: 0 } — a
    // SUCCESSFUL EMPTY result. realpathSync('') throws a bare ENOENT nobody can act on.
    const detail = probe.status !== 0
      ? (probe.stderr || "").trim() || `git exited ${probe.status}`
      : "git reported success but returned no top level";
    throw new McpError(
      ErrorCode.InternalError,
      `git binding failed: ${projectRoot} is not a git repository root — ${detail}`,
    );
  }

  let realRoot;
  let realDeclared;
  try {
    // Realpath BOTH sides. On macOS os.tmpdir() is /var/folders/… while show-toplevel returns
    // /private/var/folders/… — a raw string compare would reject every legitimate root and break
    // the exec/commit/ship machinery at the same moment this assertion started firing.
    realRoot = fs.realpathSync(raw);
    realDeclared = fs.realpathSync(projectRoot);
  } catch (err) {
    throw new McpError(
      ErrorCode.InternalError,
      `git binding failed: could not resolve real paths for ${projectRoot} / ${raw} (${err.code || err.message})`,
    );
  }

  if (realRoot !== realDeclared) {
    throw new McpError(
      ErrorCode.InternalError,
      `git binding failed: declared projectRoot ${projectRoot} is not the repository root — ` +
      `git resolved ${raw}. Refusing to operate on a repository that was not named. ` +
      `(resolved: ${realDeclared} vs ${realRoot})`,
    );
  }

  _repoRootCache.set(projectRoot, { dev: stat.dev, ino: stat.ino, realRoot });
  return realRoot;
}

/**
 * Run a git command and return its stdout exactly as git printed it, throwing McpError on failure. A
 * child that exceeds its time bound throws an error carrying `timedOut: true`. For output whose
 * leading space carries meaning, such as `status --porcelain`; everything else uses runGit.
 * requireCompleteOutput also throws when the spawn reported an error but git exited 0: output over
 * Node's limit can arrive that way, cut short.
 */
function runGitRaw(projectRoot, args, { requireCompleteOutput = false } = {}) {
  assertRepoRoot(projectRoot);
  const result = spawnSync("git", args, {
    cwd: projectRoot,
    encoding: "utf8",
    env: ceilingEnv(projectRoot),
    timeout: gitTimeoutMs(args),
  });
  throwIfTimedOut(result, args);
  if (result.status !== 0 || (requireCompleteOutput && result.error)) {
    const errorText = describeSpawnFailure(result, args) || result.stderr?.trim() || result.stdout?.trim() || "git command failed";
    throw new McpError(ErrorCode.InternalError, errorText);
  }
  return result.stdout;
}

/** runGitRaw with the output trimmed. */
export function runGit(projectRoot, args) {
  return runGitRaw(projectRoot, args).trim();
}

/**
 * Get the current branch name.
 */
export function getCurrentBranch(projectRoot) {
  return runGit(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

/**
 * Helper to slugify a string for branch names.
 */
export function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Check if this is a guardrails-off session (hooks moved to hooks.bak/).
 */
export function isGuardrailsOffSession(projectRoot) {
  return fs.existsSync(path.join(projectRoot, '.routekit', 'hooks.bak'));
}

/**
 * Check hook integrity before commit.
 */
export function checkHookIntegrity(projectRoot, projectId = "unknown") {
  const collector = ensureTelemetryStorage(projectRoot);

  try {
    if (isGuardrailsOffSession(projectRoot)) {
      collector.emit('hooks.integrity.check', projectId, { status: 'skipped_guardrails_off' });
      return { ok: true };
    }

    const hooksPath = path.join(projectRoot, '.routekit/hooks');

    // Check if hooks directory exists
    if (!fs.existsSync(hooksPath)) {
      collector.emit('hooks.integrity.check', projectId, {
        discoveredHooks: 0,
        hooksPath: '.routekit/hooks'
      });
      return { ok: true, discoveredHooks: [] };
    }

    // Scan directory for .mjs files
    let files;
    try {
      files = fs.readdirSync(hooksPath);
    } catch (error) {
      collector.emit('hooks.integrity.check', projectId, { status: 'error', error: error.message });
      return { ok: true, warning: `Failed to read hooks directory: ${error.message}` };
    }

    const discoveredHooks = files
      .filter(file => file.endsWith('.mjs'))
      .sort();

    collector.emit('hooks.integrity.check', projectId, {
      discoveredHooks: discoveredHooks.length,
      hooksPath: '.routekit/hooks'
    });

    return { ok: true, discoveredHooks };
  } catch (error) {
    collector.emit('hooks.integrity.check', projectId, { status: 'error', error: error.message });
    return { ok: true, warning: `Hook integrity check failed: ${error.message}` };
  }
}

/**
 * The changed paths in `git status --porcelain -z` output, each with its change type. -z prints names
 * unquoted and follows a rename or copy with its old path as a field of its own; both paths are listed.
 */
function changedPathsFromStatus(status) {
  const fields = status.split('\0');
  const changed = [];
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    const letters = fields[i].slice(0, 2);
    const type = letters.trim();
    changed.push({ file: fields[i].slice(3), type });
    if (/[RC]/.test(letters) && fields[i + 1]) changed.push({ file: fields[++i], type });
  }
  return changed;
}

/**
 * Check if git status shows changes to protected paths, matched by prefix. Throws on every failure of
 * that status: an unanswered check must not read as "no protected changes" and let a stash save through.
 * The error says nothing was stashed, which holds because the one caller checks before it stashes.
 * Pass includeUntracked for a save that takes untracked files: git otherwise lists a new folder as one
 * line, or not at all, which hides the protected files in it.
 */
export function hasProtectedPathChanges(projectRoot, { includeUntracked = false } = {}) {
  const protectedPaths = [
    '.routekit/hooks/',
    '.routekit/enforcement.yaml',
    '.routekit/git-policy.yaml',
    '.routekit/read-policy.yaml',
    '.claude/settings.json'
  ];

  try {
    // Listing every untracked file is limited to the folders that hold protected files, so a large
    // untracked folder elsewhere cannot overflow the output and fail this read.
    const args = ['status', '--porcelain', '-z'];
    if (includeUntracked) {
      const folders = [...new Set(protectedPaths.map((p) => p.split('/')[0]))];
      args.push('--untracked-files=all', '--', ...folders);
    }
    // Raw: an unstaged change starts with a space, and trimming it shifts the first path by one.
    const status = runGitRaw(projectRoot, args, { requireCompleteOutput: true });

    for (const { file, type } of changedPathsFromStatus(status)) {
      if (protectedPaths.some((protectedPath) => file.startsWith(protectedPath))) {
        return { hasChanges: true, file, type };
      }
    }

    return { hasChanges: false };
  } catch (error) {
    const failure = new Error(
      `The check for changed protected files could not be done, so nothing was stashed: ${error.message}`,
      { cause: error },
    );
    if (error.timedOut === true) failure.timedOut = true;
    throw failure;
  }
}

/**
 * Update backlog note status to "implemented" and move to z_implemented namespace.
 */
export function updateBacklogStatus(projectRoot, problemId, commitId = null) {
  if (!problemId || typeof problemId !== "string") {
    return { updated: false, error: "no problemId provided" };
  }
  if (!problemId.startsWith("backlog.") || problemId.startsWith("backlog.z_implemented.")) {
    return { updated: false, error: "problemId is not an active backlog item" };
  }
  const notePath = path.join(projectRoot, "notes", `${problemId}.md`);
  if (!fs.existsSync(notePath)) {
    return { updated: false, error: `note file not found: ${notePath}` };
  }
  try {
    const content = fs.readFileSync(notePath, "utf8");
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
    if (!fmMatch) return { updated: false, error: "no frontmatter found" };
    let frontmatter = fmMatch[1];
    const body = content.slice(fmMatch[0].length);
    if (/^status:\s*implemented/m.test(frontmatter)) return { updated: false, error: "already implemented" };
    frontmatter = frontmatter.replace(/^status:\s*.+$/m, "status: implemented");
    frontmatter = frontmatter.replace(/^updated:\s*.+$/m, `updated: ${Date.now()}`);
    if (commitId) {
      if (/^commitId:/m.test(frontmatter)) {
        frontmatter = frontmatter.replace(/^commitId:\s*.+$/m, `commitId: "${commitId}"`);
      } else {
        frontmatter = frontmatter.trim() + `\ncommitId: "${commitId}"`;
      }
    }
    fs.writeFileSync(notePath, `---\n${frontmatter}\n---${body}`, "utf8");
    const newProblemId = problemId.replace(/^backlog\./, "backlog.z_implemented.");
    const newPath = path.join(projectRoot, "notes", `${newProblemId}.md`);
    fs.renameSync(notePath, newPath);
    // backlog.fix.planner-note-moves-with-archived-story: the story's planner note moves with it
    // (id and forStory rewritten). This function makes no commit; its caller commits both renames.
    let plannerNote = null;
    let plannerNoteError;
    try {
      plannerNote = movePlannerNoteWithStory(path.join(projectRoot, "notes"), problemId, newProblemId);
    } catch (err) {
      plannerNoteError = err?.message || String(err);
    }
    return { updated: true, path: newPath, renamed: true, plannerNote, ...(plannerNoteError ? { plannerNoteError } : {}) };
  } catch (err) {
    return { updated: false, error: err.message };
  }
}

// Valid reasons for shipping without a problemId
export const VALID_UNLINKED_REASONS = ["hotfix", "docs-only", "infrastructure", "off-rail"];
