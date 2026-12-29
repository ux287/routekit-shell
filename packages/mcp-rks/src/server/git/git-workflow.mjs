// Workflow git operations — branch, commit, merge, PR.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { assertNotProtectedBranch, assertNotOnProtectedBranch, isProductionBranch } from "../branch-protection.mjs";
import { updateField, resolveNotesDir } from "../../dendron.mjs";
import {
  runGit,
  getCurrentBranch,
  isGuardrailsOffSession,
  checkHookIntegrity,
  updateBacklogStatus,
  VALID_UNLINKED_REASONS,
} from "./git-utils.mjs";
import { GH_SPAWN_TIMEOUT_MS, ghSpawnOptions, isSpawnTimeout } from "../gh-tools.mjs";
import { commitAndEmbed } from '../../shared/commit-and-embed.mjs';
import { coAuthorTrailer } from '../../shared/commit-attribution.mjs';
import { provenanceTrailerLine, provenanceMergeMessageArgs } from '../../shared/commit-provenance.mjs';
import { parseFrontmatter } from '../../shared/frontmatter.mjs';
import { storyChangedSinceArchAtShip } from '../../workflow/arch-verdict.mjs';
import { commitGuardPathsOutsideScope } from '../../shared/guard-surface.mjs';
import { classifyProject } from '../../shared/guard-review-store.mjs';

/**
 * backlog.fix.failed-git-status-reads-as-clean-tree: why a `git status` result cannot be read, or
 * null when it can. `error` is checked before the exit code: node can report ENOBUFS (truncated
 * output) together with status 0.
 */
function describeStatusFailure(result) {
  if (result.error) return `git status failed: ${result.error.message || String(result.error)}`;
  if (result.signal) return `git status failed: killed by ${result.signal}`;
  if (result.status !== 0) return `git status failed: ${(result.stderr || "").trim() || `exit code ${result.status}`}`;
  return null;
}

/**
 * Normalize a caller-supplied path to the repo-relative, `/`-separated form `git ls-files` prints:
 * interior `./` and `../` segments are resolved and a trailing `/` is dropped. The repo root
 * itself normalizes to `"."`.
 */
function toRepoRelative(projectRoot, p) {
  const raw = path.isAbsolute(p) ? path.relative(projectRoot, p) : p;
  const rel = path.posix.normalize(raw.split(path.sep).join("/")).replace(/\/+$/, "");
  return rel === "" ? "." : rel;
}

/**
 * Split explicit paths by whether they cover tracked content, judged by what `git ls-files`
 * reports the pathspecs match: a path covers tracked content when an index entry equals its
 * normalized form or lies beneath it (a directory, with or without a trailing slash).
 * Paths covering no index entry (untracked files, wholly untracked directories) are untracked.
 * `untrackedWithinTracked` lists the untracked, NON-ignored files git reports inside the
 * tracked paths; an ignored untracked file inside them is never listed, so it stays untracked.
 */
function splitTrackedPaths(projectRoot, paths) {
  const listed = runGit(projectRoot, ["ls-files", "-z", "--", ...paths]).split("\0").filter(Boolean);
  const trackedPaths = [];
  const untrackedPaths = [];
  for (const p of paths) {
    const rel = toRepoRelative(projectRoot, p);
    const coversTracked = rel === "." || listed.some(e => e === rel || e.startsWith(rel + "/"));
    (coversTracked ? trackedPaths : untrackedPaths).push(p);
  }
  const untrackedWithinTracked = trackedPaths.length > 0
    ? runGit(projectRoot, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...trackedPaths])
      .split("\0")
      .filter(Boolean)
    : [];
  return { trackedPaths, untrackedPaths, untrackedWithinTracked };
}

/** The untracked files among `paths` that git's exclude rules ignore, as git reports them. */
function listUntrackedIgnored(projectRoot, paths) {
  return runGit(projectRoot, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...paths])
    .split("\0")
    .filter(Boolean);
}

export async function runGitBranch({ projectRoot, name, type = "feature", baseBranch }) {
  const timestamp = new Date().toISOString();

  if (!baseBranch) {
    try {
      const configPath = [
        path.join(projectRoot, 'routekit', 'project.json'),
        path.join(projectRoot, '.rks', 'project.json'),
      ].find(p => fs.existsSync(p));
      if (configPath) {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        baseBranch = cfg.baseBranch || 'staging';
      } else {
        baseBranch = 'staging';
      }
    } catch {
      baseBranch = 'staging';
    }
  }

  if (!/^[a-zA-Z0-9_/.-]+$/.test(name)) {
    return { ok: false, error: "Branch name must be alphanumeric with hyphens, underscores, dots, or slashes only" };
  }

  const branchName = type === "rks" ? `rks/${name}` : `${type}/${name}`;
  console.error(`[rks_git_branch] ${timestamp} creating branch ${branchName} from ${baseBranch}`);

  try {
    assertNotProtectedBranch(projectRoot, baseBranch, 'create branch from');

    const currentBranch = getCurrentBranch(projectRoot);
    if (currentBranch !== baseBranch) {
      runGit(projectRoot, ["checkout", baseBranch]);
    }

    try {
      runGit(projectRoot, ["pull", "--ff-only"]);
    } catch (e) {
      // No upstream or not fast-forward - continue anyway
    }

    runGit(projectRoot, ["checkout", "-b", branchName]);

    return { ok: true, branch: branchName, baseBranch, type, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

const BRANCH_DELETE_SPAWN_TIMEOUT_MS = 30_000;

/**
 * Delete a stale local branch, deterministically (backlog.feat.ops-flow-deterministic-branch-delete).
 * Spawns git directly with no LLM, so it runs on any credential. Every refusal is decided before
 * any ref is touched, in this order: not_local_branch, current_branch, protected_branch,
 * reason_required, base_branch_missing, unmerged_commits. An unmerged branch is deleted only on an explicit
 * force: true with a non-empty reason; the pre-delete tip SHA is returned so
 * `git branch <name> <tipSha>` restores it. deleted: true is evidence-bound: it is reported only
 * when the post-delete `git branch --list <branch>` read is empty.
 *
 * @param {object} p
 * @param {string} p.projectRoot
 * @param {string} p.branch - local branch name (refs/heads/<branch>)
 * @param {boolean} [p.force=false] - delete even with commits not reachable from the base branch
 * @param {string} [p.reason] - required, non-empty, when force is true; returned as forceReason
 * @param {string} [p.baseBranch="staging"] - the branch merged-ness is measured against
 * @param {string[]} [p.protectedNames] - extra names refused as protected (working, integration, production)
 */
export async function runBranchDelete({ projectRoot, branch, force = false, reason, baseBranch = "staging", protectedNames = [] }) {
  const refuse = (code, extra = {}) => ({ ok: false, reason: code, branch, ...extra });

  if (typeof branch !== "string" || branch.trim() === "" || branch.startsWith("-")) {
    return refuse("not_local_branch", { error: "branch must be a local branch name" });
  }
  try {
    const local = runGit(projectRoot, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]);
    if (local.split("\n").map(l => l.trim()).filter(Boolean).indexOf(`refs/heads/${branch}`) === -1) {
      return refuse("not_local_branch", { error: `'${branch}' is not an existing local branch (refs/heads/${branch})` });
    }

    const current = getCurrentBranch(projectRoot);
    if (current === branch) {
      return refuse("current_branch", { error: `'${branch}' is the checked-out branch` });
    }

    const protectedSet = new Set([baseBranch, ...protectedNames].filter(Boolean));
    let protectedError = null;
    if (protectedSet.has(branch)) {
      protectedError = `'${branch}' is the project's base, working, integration or production branch`;
    } else {
      try {
        assertNotProtectedBranch(projectRoot, branch, "delete branch");
      } catch (e) {
        protectedError = e.message || String(e);
      }
    }
    if (protectedError) return refuse("protected_branch", { error: protectedError });

    const forced = force === true;
    const forceReason = typeof reason === "string" ? reason.trim() : "";
    if (forced && forceReason === "") {
      return refuse("reason_required", { error: "force: true requires a non-empty reason" });
    }

    const baseRef = runGit(projectRoot, ["for-each-ref", "--format=%(refname)", `refs/heads/${baseBranch}`])
      .split("\n").map(l => l.trim()).filter(Boolean);
    if (baseRef.indexOf(`refs/heads/${baseBranch}`) === -1) {
      return refuse("base_branch_missing", {
        baseBranch,
        error: `the base branch '${baseBranch}' has no local ref (refs/heads/${baseBranch}), so merged-ness cannot be measured; nothing was deleted`,
      });
    }

    const tipSha = runGit(projectRoot, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
    const unmergedCount = Number.parseInt(
      runGit(projectRoot, ["rev-list", "--count", `refs/heads/${baseBranch}..refs/heads/${branch}`]),
      10,
    );
    if (!Number.isFinite(unmergedCount)) {
      return { ok: false, branch, tipSha, error: "could not count commits not on the base branch" };
    }
    if (unmergedCount > 0 && !forced) {
      return refuse("unmerged_commits", {
        tipSha,
        unmergedCount,
        error: `'${branch}' has ${unmergedCount} commit(s) not reachable from ${baseBranch}; pass force: true with a reason to delete it`,
      });
    }

    const del = spawnSync("git", ["branch", "-D", "--", branch], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: BRANCH_DELETE_SPAWN_TIMEOUT_MS,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(projectRoot)) },
    });
    const stderr = (del.stderr || "").trim();
    if (del.status !== 0) {
      return { ok: false, branch, tipSha, stderr, error: stderr || `git branch -D exited ${del.status}` };
    }

    const stillListed = runGit(projectRoot, ["branch", "--list", "--", branch]);
    if (stillListed !== "") {
      return { ok: false, deleted: false, branch, tipSha, stderr, error: `git exited 0 but '${branch}' is still listed` };
    }

    const res = { ok: true, deleted: true, branch, tipSha, forced, baseBranch, unmergedCount };
    if (forced) res.forceReason = forceReason;
    return res;
  } catch (error) {
    return { ok: false, branch, error: error.message || String(error) };
  }
}

/**
 * Stage an explicit file list by runGitCommit's rule, and report what git did
 * (backlog.fix.exec-staging-failure-refuses-commit). Synchronous. runGitCommit and exec both
 * stage through this one function, so exec's index after staging is the index runGitCommit builds.
 * Returns { ok: true } or { ok: false, error, untrackedIgnored? }; a git failure is returned with
 * git's own message, never thrown.
 */
export function stageExplicitFiles({ projectRoot, files }) {
  try {
    // A listed path whose deletion is already staged (`git rm <p>`) is in neither the
    // worktree nor the index, so `git add <p>` fails with "pathspec did not match any
    // files". It needs no staging, so drop it and add only the remainder. When nothing
    // remains, run no `git add` at all — never fall through to the repo-wide `-A` below.
    // A never-tracked path stays in the remainder, so git still fails and names it
    // (backlog.fix.git-commit-add-fails-on-staged-deletion).
    const stagedDeletions = new Set(
      runGit(projectRoot, ["diff", "--cached", "--name-only", "--diff-filter=D", "-z"])
        .split("\0")
        .filter(Boolean),
    );
    const toAdd = files.filter(f => !stagedDeletions.has(toRepoRelative(projectRoot, f)));
    if (toAdd.length > 0) {
      // Tracked/untracked split, decided by `git ls-files` — never by parsing .gitignore
      // (backlog.fix.ship-path-commits-tracked-files-under-ignored-dirs). A plain `git add`
      // of a TRACKED file under an ignored directory stages it and still exits 1 with git's
      // "paths are ignored" advice. Tracked paths therefore go through `git add -u`, which
      // cannot add an untracked file by construction, so no untracked ignored file is ever
      // force-added. Untracked paths keep the plain `git add`. A path that covers tracked
      // content (a directory, a trailing-slash or `../` form) is classified by what git matches
      // (backlog.fix.git-commit-split-tracked-paths-misclassifies-dirs-and-dotdot): its tracked
      // files go through `add -u`, and only the untracked NON-ignored files git reports inside
      // it get a plain add. An ignored untracked file inside it is left untracked, not refused.
      const { trackedPaths, untrackedPaths, untrackedWithinTracked } = splitTrackedPaths(projectRoot, toAdd);
      if (untrackedPaths.length > 0) {
        // An untracked IGNORED path is refused before anything is staged. The error is built
        // from the split, so it names the ignored file itself — git's own message may name only
        // the ignored parent directory.
        const ignored = listUntrackedIgnored(projectRoot, untrackedPaths);
        if (ignored.length > 0) {
          return {
            ok: false,
            error: `runGitCommit: refusing to stage untracked ignored path(s): ${ignored.join(", ")}. An untracked file under an ignored path is never force-added; tracked files under ignored directories are staged normally.`,
            untrackedIgnored: ignored,
          };
        }
      }
      if (trackedPaths.length > 0) {
        runGit(projectRoot, ["add", "-u", "--", ...trackedPaths]);
      }
      const plainAdd = [...untrackedPaths, ...untrackedWithinTracked];
      if (plainAdd.length > 0) {
        runGit(projectRoot, ["add", "--", ...plainAdd]);
      }
    }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
  return { ok: true };
}

/** A git trailer token: letters, digits and hyphens, not starting with a hyphen. */
const TRAILER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/**
 * backlog.fix.bare-commit-refuses-guard-paths: the refusal reason when a commit would carry a guard path
 * outside its declared scope, a generated guard file, or a path set that could not be read.
 */
export const GUARD_SCOPE_REFUSAL = "guard_path_outside_commit_scope";

/** The only guardScope origins whose allowedPaths count. Any other scope, or none, declares nothing. */
const SCOPED_COMMIT_ORIGINS = Object.freeze(["build-exec", "build-ship"]);

const GOVERNED_GUARD_ROUTES =
  "A guard file reaches a commit through one of two governed routes: an off-rail story whose targetFiles list the path, shipped by rks_guardrails_on; or an approved Build story whose guard change the user approved, committed by rks_exec or rks_ship.";

/** The paths a guardScope declares: allowedPaths of a build-exec or build-ship scope, else none. */
function declaredGuardPaths(guardScope) {
  if (!guardScope || typeof guardScope !== "object" || !SCOPED_COMMIT_ORIGINS.includes(guardScope.origin)) return [];
  return Array.isArray(guardScope.allowedPaths) ? guardScope.allowedPaths.filter((p) => typeof p === "string") : [];
}

function gitPathList(projectRoot, args) {
  return runGit(projectRoot, args).split("\0").filter(Boolean);
}

/**
 * Every path one runGitCommit call would put in its commit, read from git BEFORE anything is staged: each
 * named path as given (made repo-relative), plus what git resolves the named pathspecs to (changed, deleted
 * and untracked-not-ignored files, and staged entries); for stageAll, every changed, deleted and
 * untracked-not-ignored path. Structured mode adds every path already staged in the index (both sides of a
 * staged rename, as --no-renames reports them), because it commits the whole index; verbatim mode commits
 * only the named paths. A git failure throws.
 */
function wouldBeCommittedPaths({ projectRoot, files, verbatim, stageAll }) {
  const paths = new Set();
  if (Array.isArray(files) && files.length > 0) {
    const named = files.map((f) => String(f));
    for (const f of named) {
      const rel = toRepoRelative(projectRoot, f);
      if (rel !== ".") paths.add(rel);
    }
    for (const p of gitPathList(projectRoot, ["ls-files", "-z", "--modified", "--deleted", "--others", "--exclude-standard", "--", ...named])) paths.add(p);
    for (const p of gitPathList(projectRoot, ["diff", "--cached", "--name-only", "--no-renames", "-z", "--", ...named])) paths.add(p);
  } else if (stageAll === true) {
    for (const p of gitPathList(projectRoot, ["ls-files", "-z", "--modified", "--deleted", "--others", "--exclude-standard"])) paths.add(p);
  }
  if (!verbatim) {
    for (const p of gitPathList(projectRoot, ["diff", "--cached", "--name-only", "--no-renames", "-z"])) paths.add(p);
  }
  return [...paths];
}

/**
 * backlog.fix.bare-commit-refuses-guard-paths: the refusal for a commit that would carry a guard path its
 * caller did not declare, or any generated guard file, or null when it carries none. guardScope is internal
 * ({ origin, allowedPaths }); only origins build-exec and build-ship declare paths, and no MCP handler
 * forwards one. A path set that cannot be read refuses (fail closed). Reads only; stages nothing.
 */
export function commitGuardRefusal({ projectRoot, files, verbatim = false, stageAll = false, guardScope } = {}) {
  let paths;
  try {
    paths = wouldBeCommittedPaths({ projectRoot, files, verbatim, stageAll });
  } catch (error) {
    return {
      ok: false,
      reason: GUARD_SCOPE_REFUSAL,
      guardPaths: [],
      generatedGuardPaths: [],
      error: `runGitCommit: cannot read the paths this commit would contain (${error?.message || String(error)}), so it cannot tell whether a guard path is among them; refusing. Nothing was staged or committed. ${GOVERNED_GUARD_ROUTES}`,
    };
  }
  if (paths.length === 0) return null;
  let projectKind;
  try {
    projectKind = classifyProject(projectRoot);
  } catch {
    projectKind = "unknown";
  }
  const { guardPaths, generatedGuardPaths } = commitGuardPathsOutsideScope({ paths, projectKind, allowedPaths: declaredGuardPaths(guardScope) });
  if (guardPaths.length === 0) return null;
  const generatedPart = generatedGuardPaths.length > 0
    ? ` Generated guard file(s) ${generatedGuardPaths.join(", ")} are rendered from another guard file and reach a commit only through rks_guardrails_on; no runGitCommit route commits one, whatever scope its caller declares.`
    : "";
  return {
    ok: false,
    reason: GUARD_SCOPE_REFUSAL,
    guardPaths,
    generatedGuardPaths,
    error: `runGitCommit: refusing to commit guard path(s) outside this commit's declared scope: ${guardPaths.join(", ")}.${generatedPart} Nothing was staged or committed. ${GOVERNED_GUARD_ROUTES}`,
  };
}

export async function runGitCommit({ projectRoot, message, rawMessage, scope, type, files, storyId, coAuthor, trailers, stageAll = false, guardScope }) {
  const timestamp = new Date().toISOString();
  const verbatim = rawMessage !== undefined;
  console.error(`[rks_git_commit] ${timestamp} mode=${verbatim ? "verbatim" : "structured"} type=${verbatim ? "(none)" : (type ?? "feat")} scope=${scope || "(none)"}`);

  // Exactly one of `message` (structured) or `rawMessage` (verbatim) is required. A structured
  // call with no message would otherwise commit the literal subject `feat: undefined`.
  if (!verbatim && (message === undefined || message === null)) {
    return {
      ok: false,
      error: "runGitCommit: one of message or rawMessage is required (message builds a conventional-commit subject; rawMessage commits a complete message verbatim).",
      metadata: { timestamp },
    };
  }

  // Verbatim mode (backlog.feat.governed-adhoc-commit-verbatim-message). Every guard runs
  // BEFORE any staging, so a refused call leaves HEAD and the index exactly as it found them.
  if (verbatim) {
    // 1. Mutual exclusivity: the caller owns the whole message, so no field that would
    //    rewrite it may be combined with it. No silent precedence — name the field.
    const conflicting = { type, scope, message, storyId, coAuthor, trailers: Array.isArray(trailers) && trailers.length === 0 ? undefined : trailers };
    for (const [field, value] of Object.entries(conflicting)) {
      if (value !== undefined && value !== null) {
        return {
          ok: false,
          error: `runGitCommit: rawMessage cannot be combined with ${field}. rawMessage is committed verbatim as the complete message (subject, body and trailers); omit ${field}, or drop rawMessage and use the structured message form.`,
          metadata: { timestamp },
        };
      }
    }
    // 2. A non-empty message.
    if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
      return {
        ok: false,
        error: "runGitCommit: rawMessage is empty or whitespace-only. Supply the complete commit message.",
        metadata: { timestamp },
      };
    }
    // 3. Explicit paths, regardless of stageAll: verbatim mode commits only the named paths.
    if (!Array.isArray(files) || files.length === 0) {
      return {
        ok: false,
        error: "runGitCommit: rawMessage requires a non-empty files list; verbatim mode commits only the named paths (stageAll is not accepted). A staged rename needs both the old and the new path listed.",
        metadata: { timestamp },
      };
    }
  }

  // An absent or empty `files` never silently becomes a repo-wide `git add -A`: the caller must
  // either name the files or state `stageAll: true` explicitly. The opt-in is never inferred from
  // `files`, and this checks the caller's ORIGINAL argument, never the remainder left after
  // already-staged deletions are dropped below (backlog.fix.git-commit-broad-add-fallback).
  const hasExplicitFiles = Array.isArray(files) && files.length > 0;
  if (!hasExplicitFiles && stageAll !== true) {
    return {
      ok: false,
      error: "runGitCommit: the files argument is absent or empty, and there is no all-files fallback. Pass an explicit files list, or stageAll: true to stage every change.",
      metadata: { timestamp },
    };
  }

  // backlog.fix.exec-plan-commit-linkage-review-followups (AC13): a supplied trailer is refused, with
  // no staging and no commit, when its key is not a git trailer token or its key or value carries a
  // CR or LF (which would add lines to the trailer block). Entries the extraTrailerLines filter drops
  // (non-string or empty key/value) are still silently dropped.
  for (const t of Array.isArray(trailers) ? trailers : []) {
    if (!(t && typeof t.key === "string" && t.key.length > 0 && typeof t.value === "string" && t.value.length > 0)) continue;
    if (!TRAILER_KEY_RE.test(t.key) || /[\r\n]/.test(t.key) || /[\r\n]/.test(t.value)) {
      return {
        ok: false,
        error: `runGitCommit: trailer ${JSON.stringify(t.key)} refused: the key must match ${TRAILER_KEY_RE} and neither key nor value may contain CR or LF.`,
        metadata: { timestamp },
      };
    }
  }

  try {
    const currentBranch = getCurrentBranch(projectRoot);
    assertNotOnProtectedBranch(projectRoot, currentBranch, 'commit');

    const integrityCheck = checkHookIntegrity(projectRoot);
    if (!integrityCheck.ok) {
      return { ok: false, error: integrityCheck.error, missingHooks: integrityCheck.missingHooks, recovery: integrityCheck.recovery };
    }

    // backlog.fix.bare-commit-refuses-guard-paths: before ANY staging, so a refusal leaves HEAD and the
    // index exactly as found. Every caller of this function passes through here.
    const guardRefusal = commitGuardRefusal({ projectRoot, files, verbatim, stageAll, guardScope });
    if (guardRefusal) {
      return { ...guardRefusal, metadata: { timestamp } };
    }

    if (hasExplicitFiles) {
      // backlog.fix.exec-staging-failure-refuses-commit: one staging rule, shared with exec.
      const staged = stageExplicitFiles({ projectRoot, files });
      if (!staged.ok) {
        if (Array.isArray(staged.untrackedIgnored)) {
          return { ok: false, error: staged.error, untrackedIgnored: staged.untrackedIgnored, metadata: { timestamp } };
        }
        throw new Error(staged.error);
      }
    } else {
      // Reached only with stageAll === true; the guard above returns otherwise.
      runGit(projectRoot, ["add", "-A"]);
    }

    if (verbatim) {
      // No-changes is judged against the NAMED paths only. A whole-index count would let an
      // unrelated pre-staged path pass the check while the named paths are unchanged.
      const namedStaged = runGit(projectRoot, ["diff", "--cached", "--name-only", "--", ...files])
        .split("\n")
        .filter(l => l.trim().length > 0);
      if (namedStaged.length === 0) {
        return { ok: false, error: "No changes to commit in the named files", metadata: { timestamp } };
      }

      // Path-scoped partial commit: entries staged outside `files` stay staged and
      // uncommitted. commitAndEmbed commits with --cleanup=verbatim -F -, so the message
      // bytes are exactly the caller's. committedPaths is read back from git.
      const { commitId, committedPaths, ragEmbedWarning: embedWarn } = await commitAndEmbed(projectRoot, rawMessage, { pathspec: files, provenance: { defaultTool: "rks_git_commit" } });
      const committedList = committedPaths ?? [];
      return {
        ok: true, commitId: commitId.slice(0, 7), fullCommitId: commitId, branch: currentBranch,
        committedPaths: committedList, filesChanged: committedList.length, type: null, scope: null,
        metadata: { timestamp },
        ...(embedWarn ? { ragEmbedWarning: embedWarn } : {}),
      };
    }

    const cached = spawnSync("git", ["diff", "--cached", "--name-only"], { cwd: projectRoot, encoding: "utf8" });
    const stagedFiles = cached.stdout.split("\n").filter(l => l.trim().length > 0);
    if (stagedFiles.length === 0) {
      return { ok: false, error: "No changes to commit" };
    }
    const staged = stagedFiles.length;

    const scopePart = scope ? `(${scope})` : "";
    // The Co-Authored-By trailer comes ONLY from a caller-supplied coAuthor ('Name <email>');
    // rks never writes a model name of its own (backlog.fix.commit-trailer-hardcodes-stale-model-name).
    // `Story: <storyId>` goes in the SAME trailer block as Co-Authored-By when there is one (no
    // blank line between them), and otherwise opens its own trailer block (\n\n), so
    // `git interpret-trailers --parse` always reports it. It is the evidence
    // repairPhaseToIntegrated's line-exact findStoryTrailerCommit looks for after a manual merge.
    const coAuthorPart = coAuthorTrailer(coAuthor);
    const storyLine = typeof storyId === "string" && storyId.length > 0 ? `${coAuthorPart ? "\n" : "\n\n"}Story: ${storyId}` : "";
    // The `feat` default applies in structured mode only (it used to be a destructure default,
    // which made a caller-supplied type indistinguishable from the default).
    // backlog.feat.exec-plan-commit-linkage (AC1): optional extra trailers ([{ key, value }],
    // e.g. Plan-Hash and Run-Id) render as `Key: value` in the SAME trailer block as Story /
    // Co-Authored-By. Absent or empty leaves the message byte-identical to before.
    const extraTrailerLines = (Array.isArray(trailers) ? trailers : [])
      .filter((t) => t && typeof t.key === "string" && t.key.length > 0 && typeof t.value === "string" && t.value.length > 0)
      .map((t) => `${t.key}: ${t.value}`);
    const extraTrailerPart = extraTrailerLines.length > 0
      ? `${coAuthorPart || storyLine ? "\n" : "\n\n"}${extraTrailerLines.join("\n")}`
      : "";
    const structuredType = type ?? "feat";
    const fullMessage = `${structuredType}${scopePart}: ${message}${coAuthorPart}${storyLine}${extraTrailerPart}`;

    // `committedPaths` is part of commitAndEmbed's contract and is read back from git inside
    // it. This used to re-derive the same list one line later with its own
    // `git diff HEAD~1 HEAD` — a second copy of a rule, free to disagree with the first, and
    // with two failure modes of its own: `HEAD~1` does not resolve on a root commit, and being
    // spawnSync it failed SILENTLY, yielding `[]` with no error and no warning. Nothing checked
    // its status. Adding `--root` here would only have made a redundant derivation correct;
    // deleting it removes the disagreement instead.
    const { commitId, committedPaths, ragEmbedWarning: embedWarn } = await commitAndEmbed(projectRoot, fullMessage, { provenance: { defaultTool: "rks_git_commit" } });

    const committedFiles = committedPaths ?? [];
    const isDocsOnly = committedFiles.length > 0 && committedFiles.every(f => f.startsWith("notes/") && f.endsWith(".md"));

    const result = {
      ok: true, commitId: commitId.slice(0, 7), fullCommitId: commitId, branch: currentBranch,
      filesChanged: staged, type: structuredType, scope: scope || null, metadata: { timestamp },
      ...(embedWarn ? { ragEmbedWarning: embedWarn } : {}),
    };

    if (isDocsOnly) {
      result.hint = "Docs-only commit detected. Next step: rks_rag_embed to index your changes. No push needed for local docs work.";
    }

    return result;
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runGitMerge({ projectRoot, targetBranch = "staging", deleteBranch = false }) {
  const timestamp = new Date().toISOString();

  try {
    const sourceBranch = getCurrentBranch(projectRoot);

    if (sourceBranch === targetBranch) {
      return { ok: false, error: `Already on ${targetBranch}, nothing to merge` };
    }

    if (targetBranch === "staging") {
      return { ok: false, error: "Direct merge to staging not allowed - use PR flow", hint: "Use rks_staging_pr to create a PR, then rks_staging_merge to merge it. This ensures PR visibility in GitHub." };
    }

    console.error(`[rks_git_merge] ${timestamp} merging ${sourceBranch} into ${targetBranch}`);

    const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
    if (status.stdout.trim()) {
      return { ok: false, error: "Uncommitted changes - commit or stash first" };
    }

    runGit(projectRoot, ["checkout", targetBranch]);
    try { runGit(projectRoot, ["pull", "--ff-only"]); } catch (e) { /* No upstream */ }

    // backlog.feat.commit-provenance-trailer: a merge commit (non-fast-forward) carries the trailer.
    const mergeResult = spawnSync("git", ["merge", sourceBranch, "--no-edit", ...provenanceMergeMessageArgs(`Merge branch '${sourceBranch}' into ${targetBranch}`, { defaultTool: "rks_git_merge" })], { cwd: projectRoot, encoding: "utf8" });

    if (mergeResult.status !== 0) {
      spawnSync("git", ["merge", "--abort"], { cwd: projectRoot });
      runGit(projectRoot, ["checkout", sourceBranch]);
      return { ok: false, error: "Merge conflict detected", conflictOutput: mergeResult.stdout + mergeResult.stderr, suggestion: "Resolve conflicts manually or rebase" };
    }

    const commitId = runGit(projectRoot, ["rev-parse", "HEAD"]);

    if (deleteBranch) {
      runGit(projectRoot, ["branch", "-d", sourceBranch]);
    }

    return { ok: true, merged: true, sourceBranch, targetBranch, commitId: commitId.slice(0, 7), branchDeleted: deleteBranch, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

/**
 * The Test Plan line of a PR body. Ticked only when a result for this PR's own story says that tests
 * ran and passed. Skipped, failed, zero-test, unknown and other-story results are never ticked.
 */
function testsLine(testResults, problemId) {
  const notRecorded = "- [ ] Local test result not recorded";
  if (!testResults || !problemId || testResults.problemId !== problemId) return notRecorded;
  if (testResults.testsSkipped) return "- [ ] Tests skipped";
  const { passed, passCount, failCount } = testResults;
  if (passed === false || failCount > 0) return "- [ ] Tests failed locally";
  const passing = (passed === true || passed === undefined) && typeof passCount === "number" && passCount > 0 && failCount === 0;
  return passing ? "- [x] Tests pass locally" : notRecorded;
}

export async function runGitPR({ projectRoot, targetBranch = "staging", title, problemId, reason, summary, autoMerge = false, squash = true, projectId = "unknown", testResults = null, costBlock = null }) {
  const timestamp = new Date().toISOString();
  const collector = ensureTelemetryStorage(projectRoot);

  let currentBranch;
  try {
    // Same-branch check first — if already on target, no PR needed regardless of params
    try {
      currentBranch = getCurrentBranch(projectRoot);
      if (currentBranch === targetBranch) {
        return { ok: true, skipped: true, sourceBranch: currentBranch, targetBranch, reason: "Already on target branch — commit pushed directly to working branch" };
      }
    } catch (err) {
      // backlog.fix.rungit-and-backup-git-spawns-unbounded: a timed-out read leaves the branch
      // unknown, so stop before the note is marked implemented, committed or pushed.
      if (err?.timedOut === true) {
        return { ok: false, error: `Could not read the current branch: ${err.message}`, hint: "Nothing was changed, committed or pushed. Find out why git is slow or hanging, then retry." };
      }
      /* no git repo — fall through to validation */
    }

    if (!problemId && !reason) {
      return { ok: false, error: "Either problemId or reason is required", hint: `Provide problemId to link to a backlog story, or reason for unlinked changes. Valid reasons: ${VALID_UNLINKED_REASONS.join(", ")}` };
    }
    if (reason && !VALID_UNLINKED_REASONS.includes(reason)) {
      return { ok: false, error: `Invalid reason '${reason}'. Valid reasons: ${VALID_UNLINKED_REASONS.join(", ")}` };
    }

    if (isProductionBranch(projectRoot, targetBranch)) {
      return { ok: false, error: `PRs must not target "${targetBranch}" (production branch). Use rks_release to promote to production.`, hint: "This rail prevents workflow violations. Only rks_release can advance the production branch." };
    }

    const mode = problemId ? "linked" : "unlinked";
    console.error(`[rks_git_pr] ${timestamp} creating PR from ${currentBranch} to ${targetBranch} mode=${mode}${reason ? ` reason=${reason}` : ""}`);

    let backlogResult = { updated: false };
    let backlogEmbedWarning;
    if (problemId) {
      const oldNotePath = path.join(projectRoot, "notes", `${problemId}.md`);
      // backlog.fix.ship-refuses-story-changed-since-arch (AC9): re-check the story against its ARCH approval
      // before marking it implemented, so rks_staging_pr and rks_ship never ship a story that changed since
      // ARCH approved it. When only the archived counterpart (backlog.z_implemented.*) exists, that note is
      // re-checked instead and a passing one continues to updateBacklogStatus as today. No note at all, or a
      // read or parse that throws, refuses fail closed.
      let shipArch;
      try {
        const archivedId = problemId.startsWith("backlog.") && !problemId.startsWith("backlog.z_implemented.")
          ? `backlog.z_implemented.${problemId.slice("backlog.".length)}`
          : null;
        const archivedNotePath = archivedId ? path.join(projectRoot, "notes", `${archivedId}.md`) : null;
        const checkedPath = fs.existsSync(oldNotePath)
          ? oldNotePath
          : (archivedNotePath && fs.existsSync(archivedNotePath) ? archivedNotePath : null);
        shipArch = checkedPath
          ? storyChangedSinceArchAtShip(parseFrontmatter(fs.readFileSync(checkedPath, "utf8")), problemId)
          : {
            changed: true,
            failedClosed: true,
            message: `Story ${problemId} has no story note (${oldNotePath}${archivedNotePath ? ` or ${archivedNotePath}` : ""}), so its ARCH approval cannot be re-checked. Refusing (fail closed).`,
          };
      } catch (err) {
        shipArch = {
          changed: true,
          failedClosed: true,
          message: `Story ${problemId}: its ARCH approval could not be re-checked (${err?.message || err}). Refusing (fail closed).`,
        };
      }
      if (shipArch.changed) {
        return { ok: false, reason: "story_changed_since_arch", failedClosed: shipArch.failedClosed === true, error: `Ship refused: story_changed_since_arch. ${shipArch.message}` };
      }
      backlogResult = updateBacklogStatus(projectRoot, problemId);
      if (backlogResult.updated) {
        try {
          const oldRelPath = path.relative(projectRoot, oldNotePath);
          const newRelPath = path.relative(projectRoot, backlogResult.path);
          runGit(projectRoot, ["add", oldRelPath, newRelPath]);
          const { ragEmbedWarning } = await commitAndEmbed(projectRoot, `docs(backlog): mark ${problemId} implemented`, { provenance: { defaultTool: "rks_staging_pr" } });
          if (ragEmbedWarning) backlogEmbedWarning = ragEmbedWarning;
        } catch (err) {
          // Continue even if commit fails
        }
      }
    }

    if (!isGuardrailsOffSession(projectRoot)) {
      const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
      const statusFailure = describeStatusFailure(status);
      if (statusFailure) {
        return { ok: false, error: `Cannot create a PR: ${statusFailure}`, hint: "Nothing was pushed and no PR was created. Fix the git status failure, then retry." };
      }
      if (status.stdout.trim()) {
        return { ok: false, error: "Uncommitted changes - commit first" };
      }
    }

    const pushResult = spawnSync("git", ["push", "-u", "origin", currentBranch], { cwd: projectRoot, encoding: "utf8" });
    if (pushResult.status !== 0) {
      return { ok: false, error: `Push failed: ${pushResult.stderr}` };
    }

    const bodyLines = ["## Summary"];
    if (problemId) bodyLines.push(`- Implements \`${problemId}\``);
    if (summary) bodyLines.push(`- ${summary}`);
    bodyLines.push("");

    if (costBlock) {
      bodyLines.push("<details>");
      bodyLines.push("<summary>Token Cost & Efficiency</summary>");
      bodyLines.push("");
      bodyLines.push(costBlock);
      bodyLines.push("</details>");
      bodyLines.push("");
    }

    // A result that names a story says nothing about a PR for another story, or for none.
    if (testResults && (!testResults.problemId || testResults.problemId === problemId)) {
      bodyLines.push("## Test Results");
      if (testResults.testsSkipped) {
        bodyLines.push(`Tests skipped — ${testResults.skipReason || "paired test story will cover test execution"}.`);
      } else {
        bodyLines.push("| Metric | Value |");
        bodyLines.push("|--------|-------|");
        // A count that was not observed is rendered as unavailable, never as 0 or as a pass.
        const countsKnown = typeof testResults.passCount === "number" && typeof testResults.failCount === "number";
        if (countsKnown) {
          const status = testResults.passed !== false && testResults.failCount === 0 ? "✅ Passed" : "❌ Failed";
          bodyLines.push(`| Status | ${status} |`);
          bodyLines.push(`| Tests | ${testResults.passCount} passed${testResults.failCount > 0 ? `, ${testResults.failCount} failed` : ""} |`);
        } else {
          const reason = testResults.countsUnavailableReason ? ` (${testResults.countsUnavailableReason})` : "";
          bodyLines.push(`| Status | ${testResults.passed === false ? "❌ Failed" : "⚠️ Counts unavailable"} |`);
          bodyLines.push(`| Tests | counts unavailable${reason} |`);
        }
        if (testResults.duration) bodyLines.push(`| Duration | ${testResults.duration} |`);
        if (testResults.runner) bodyLines.push(`| Runner | ${testResults.runner} |`);
        if (testResults.attempts !== undefined) bodyLines.push(`| Attempts | ${testResults.attempts} |`);
      }
      bodyLines.push("");
    }

    bodyLines.push("## Test Plan");
    bodyLines.push(testsLine(testResults, problemId));
    bodyLines.push("- [x] Executed via rks_exec");
    bodyLines.push("");
    bodyLines.push("🤖 Generated with RouteKit Shell");
    const body = bodyLines.join("\n");

    const prTitle = title || `feat: ${problemId || currentBranch}`;
    const createResult = spawnSync("gh", ["pr", "create", "--base", targetBranch, "--title", prTitle, "--body", body], ghSpawnOptions(projectRoot));

    // Before the exit code: a call stopped at the limit can still report exit code 0.
    if (isSpawnTimeout(createResult)) {
      return {
        ok: false,
        error: `gh pr create timed out or was killed (limit ${GH_SPAWN_TIMEOUT_MS}ms); the outcome is unknown`,
        outcome: "unknown",
        timeout_at: "gh_pr_create",
        timeoutMs: GH_SPAWN_TIMEOUT_MS,
        sourceBranch: currentBranch,
        targetBranch,
        hint: `The PR may exist. Before any retry, run: gh pr list --head ${currentBranch} --base ${targetBranch} --state all`,
      };
    }
    if (createResult.status !== 0) {
      // A start failure (gh missing) carries an error and no stderr.
      const detail = createResult.error && !createResult.stderr ? createResult.error.message : createResult.stderr;
      return { ok: false, error: `PR creation failed: ${detail}` };
    }

    const prUrl = createResult.stdout.trim();

    // Evidence-bound: autoMerge reports what gh actually applied, not what was requested.
    let autoMergeApplied = false;
    let autoMergeError;
    let autoMergeUnknown = null;
    if (autoMerge) {
      const mergeFlag = squash ? "--squash" : "--merge";
      // backlog.feat.commit-provenance-trailer AC8: --body sets the message of the commit GitHub
      // creates when auto-merge fires, so it carries the Rks-Provenance line. Only the argv rks
      // passes is tested; whether GitHub applies --body to an auto-merge is not verified here.
      const mergeBody = provenanceTrailerLine({ defaultTool: "rks_staging_pr" });
      const mergeResult = spawnSync("gh", ["pr", "merge", prUrl, mergeFlag, "--delete-branch", "--auto", "--body", mergeBody], ghSpawnOptions(projectRoot));
      if (isSpawnTimeout(mergeResult)) {
        // autoMerge stays false: not observed as applied. GitHub may still have applied it.
        autoMergeError = `gh pr merge timed out or was killed (limit ${GH_SPAWN_TIMEOUT_MS}ms); the outcome is unknown`;
        autoMergeUnknown = { autoMergeOutcome: "unknown", autoMergeHint: `Auto-merge may be on. To check, run: gh pr view ${prUrl} --json state,autoMergeRequest` };
      } else if (mergeResult && mergeResult.status === 0) {
        autoMergeApplied = true;
      } else {
        autoMergeError = (mergeResult && (mergeResult.stderr || (mergeResult.error && mergeResult.error.message))) || `gh pr merge exited with status ${mergeResult ? mergeResult.status : "unknown"}`;
      }
    }

    collector.emit("pr.created", projectId, { url: prUrl, sourceBranch: currentBranch, targetBranch, problemId: problemId || null, reason: reason || null, mode: problemId ? "linked" : "unlinked", autoMerge: autoMergeApplied, ...(autoMergeError ? { autoMergeError } : {}) });

    if (reason && !problemId) {
      collector.emit("pr.unlinked", projectId, { url: prUrl, reason, sourceBranch: currentBranch, targetBranch, hint: "PR created without story linkage - requires human approval in child projects" });
    }

    return { ok: true, url: prUrl, sourceBranch: currentBranch, targetBranch, autoMerge: autoMergeApplied, ...(autoMergeError ? { autoMergeError } : {}), ...(autoMergeUnknown ?? {}), squash, problemId: problemId || null, backlogUpdated: backlogResult.updated, metadata: { timestamp }, ...(backlogEmbedWarning ? { ragEmbedWarning: backlogEmbedWarning } : {}) };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}
