// Atomic git operations — stash, reset, revert, tag, cherry-pick, restore, checkout.
import { spawnSync } from "child_process";
import path from "node:path";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { runGit, getCurrentBranch, hasProtectedPathChanges } from "./git-utils.mjs";
import { hasProvenanceTrailer, provenanceMergeMsgTrailerArgs, provenanceCommitTrailerArgs } from "../../shared/commit-provenance.mjs";

/**
 * backlog.feat.commit-provenance-trailer-remaining-sites AC3/AC4: make the commit that a
 * `git revert` or `git cherry-pick` would make, carrying the Rks-Provenance line, without ever
 * rewriting or amending a created commit. The change is applied with --no-commit and then
 * committed once with the trailer (commitArgs). The no-commit apply would also sweep in changes
 * already staged, which the plain command refuses, so a staged index goes straight to the plain
 * command and gets its refusal. If the apply or the commit fails (a conflict, an empty result, a
 * bad ref), the partial state is undone with `reset --merge` and the plain command (legacyArgs)
 * runs instead, so the caller gets the state and error it got before (REVERT_HEAD or
 * CHERRY_PICK_HEAD, and --abort works).
 */
function applyAndCommitStamped(projectRoot, applyArgs, commitArgs, legacyArgs) {
  // runGit throughout, so the repo-root binding and ceiling env apply to every step.
  try {
    runGit(projectRoot, ["diff", "--cached", "--quiet"]);
  } catch {
    runGit(projectRoot, legacyArgs);
    return;
  }
  try {
    runGit(projectRoot, applyArgs);
  } catch {
    try { runGit(projectRoot, ["reset", "--merge"]); } catch { /* nothing to undo */ }
    runGit(projectRoot, legacyArgs);
    return;
  }
  try {
    runGit(projectRoot, commitArgs());
  } catch {
    try { runGit(projectRoot, ["reset", "--merge"]); } catch { /* nothing to undo */ }
    runGit(projectRoot, legacyArgs);
  }
}

/**
 * Read refs/stash. backlog.fix.stash-created-detected-by-ref-movement: whether a save created an
 * entry is decided by this ref moving, never by git's (localized, version-dependent) message text.
 *
 * backlog.fix.stash-ref-read-error-not-absent: three outcomes, never two. Returns
 * `{ sha: '<sha>' }` when the ref is present, `{ sha: null }` when it is ABSENT (exit 1 with empty
 * stdout and stderr, the only silent "no such ref" outcome of `rev-parse -q --verify`), and
 * `{ error }` for every other outcome: another exit status, exit 0 with empty stdout, a spawn error,
 * a signal or timeout, or a thrown repo-root assertion. A failed read is surfaced, never mapped to
 * "no stash". `runGit` cannot carry the exit status, so the read is a direct `spawnSync` (from bare
 * "child_process") with the repo-root binding asserted through runGit first and the same ceiling
 * env runGit applies. Same rule as exec/backup.mjs readStashSha.
 */
function readStashRef(projectRoot) {
  try {
    // runGit asserts projectRoot IS the repository top level before it spawns.
    runGit(projectRoot, ['rev-parse', '--git-dir']);
  } catch (err) {
    return { error: err?.message || String(err) };
  }
  const parent = path.dirname(path.resolve(projectRoot));
  const env = parent && parent !== path.resolve(projectRoot)
    ? { ...process.env, GIT_CEILING_DIRECTORIES: parent }
    : { ...process.env };
  const res = spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/stash'], {
    cwd: projectRoot, encoding: 'utf8', env, timeout: 30_000,
  });
  return classifyStashRefRead(res);
}

/** Classify a `git rev-parse -q --verify refs/stash` spawn result into { sha } or { error }. */
function classifyStashRefRead(res) {
  if (!res) return { error: 'git rev-parse refs/stash returned no result' };
  if (res.error) return { error: `git rev-parse refs/stash spawn error: ${res.error.message || String(res.error)}` };
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  if (res.status === 0) {
    return stdout ? { sha: stdout } : { error: 'git rev-parse refs/stash exited 0 with no output' };
  }
  if (res.status === 1 && !stdout && !stderr) return { sha: null };
  const how = res.signal ? `killed by ${res.signal}` : `exited ${res.status}`;
  return { error: `git rev-parse refs/stash ${how}${stderr ? `: ${stderr}` : ''}` };
}

/**
 * Handle git stash operations.
 * save returns stashCreated/stashSha from refs/stash movement. pop with stashSha pops that
 * entry at its current index (it takes precedence over stashIndex) and returns ok false with a
 * "not found" error, popping nothing, when the SHA is no longer in the stash list.
 */
export async function runGitStash({ projectRoot, action = 'save', message, stashIndex, stashSha, includeUntracked = false }) {
  const timestamp = new Date().toISOString();
  console.error(`[rks_stash] ${timestamp} action=${action}`);

  try {
    switch (action) {
      case 'save': {
        const protectedCheck = hasProtectedPathChanges(projectRoot, { includeUntracked });
        if (protectedCheck.hasChanges) {
          return {
            ok: false,
            error: 'Cannot stash changes to protected paths',
            details: `File: ${protectedCheck.file} (${protectedCheck.type})`,
            hint: 'Protected paths include .routekit/hooks/ and enforcement configs. Use rks_guardrails_off for governed hook changes, or commit these changes through a proper workflow.'
          };
        }

        const before = readStashRef(projectRoot);
        if (before.error) {
          // No push has run, so this save observably created no stash: stashCreated false.
          return {
            ok: false,
            action: 'save',
            reason: 'stash_ref_unreadable',
            stashCreated: false,
            stashSha: null,
            error: `refs/stash could not be read before git stash push; no stash push ran and nothing was stashed (${before.error})`,
            metadata: { timestamp },
          };
        }
        const args = ['stash', 'push'];
        if (includeUntracked) args.push('-u');
        if (message) args.push('-m', message);
        const result = runGit(projectRoot, args);
        // Exit status cannot discriminate a save that stashed nothing; only the ref movement can.
        const after = readStashRef(projectRoot);
        if (after.error) {
          // The push ran and its outcome is unobserved: stashCreated is unknown (null), never false.
          return {
            ok: false,
            action: 'save',
            reason: 'stash_ref_unreadable',
            message: result,
            stashCreated: null,
            stashSha: null,
            error: `refs/stash could not be read after git stash push (${after.error}); a stash may have been created, check git stash list`,
            metadata: { timestamp },
          };
        }
        const beforeSha = before.sha;
        const afterSha = after.sha;
        const stashCreated = Boolean(afterSha) && afterSha !== beforeSha;
        return {
          ok: true,
          action: 'save',
          message: result,
          stashCreated,
          stashSha: stashCreated ? afterSha : null,
          metadata: { timestamp },
        };
      }
      case 'list': {
        const stashes = runGit(projectRoot, ['stash', 'list']);
        return { ok: true, action: 'list', stashes: stashes.split('\n').filter(Boolean), metadata: { timestamp } };
      }
      case 'apply': {
        const args = ['stash', 'apply'];
        if (stashIndex !== undefined) args.push(`stash@{${stashIndex}}`);
        runGit(projectRoot, args);
        return { ok: true, action: 'apply', stashIndex: stashIndex ?? 0, metadata: { timestamp } };
      }
      case 'pop': {
        if (stashSha) {
          const listed = runGit(projectRoot, ['stash', 'list', '--format=%H']).split('\n').map((l) => l.trim()).filter(Boolean);
          const index = listed.indexOf(stashSha);
          if (index === -1) {
            return { ok: false, action: 'pop', reason: 'stash_not_found', stashSha, error: `Recorded stash ${stashSha} not found in the stash list; nothing was popped` };
          }
          runGit(projectRoot, ['stash', 'pop', `stash@{${index}}`]);
          return { ok: true, action: 'pop', stashIndex: index, stashSha, metadata: { timestamp } };
        }
        const args = ['stash', 'pop'];
        if (stashIndex !== undefined) args.push(`stash@{${stashIndex}}`);
        runGit(projectRoot, args);
        return { ok: true, action: 'pop', stashIndex: stashIndex ?? 0, metadata: { timestamp } };
      }
      case 'drop': {
        const args = ['stash', 'drop'];
        if (stashIndex !== undefined) args.push(`stash@{${stashIndex}}`);
        runGit(projectRoot, args);
        return { ok: true, action: 'drop', stashIndex: stashIndex ?? 0, metadata: { timestamp } };
      }
      default:
        throw new McpError(ErrorCode.InvalidInput, `Unsupported stash action: ${action}`);
    }
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runGitReset({ projectRoot, mode = 'mixed', target = 'HEAD', confirm = false }) {
  const timestamp = new Date().toISOString();
  console.error(`[rks_reset] ${timestamp} mode=${mode} target=${target}`);

  if (mode === 'hard' && !confirm) {
    return { ok: false, error: 'Hard reset requires confirm=true', hint: 'This will discard uncommitted changes' };
  }

  // backlog.feat.git-tools-refuse-option-refspec-range-args: target is one commit, resolved to its
  // SHA before any git write, so an option (--hard) or a range never reaches git reset.
  const resolvedTarget = resolveSingleCommit(projectRoot, target, 'target');
  if (!resolvedTarget.ok) return resolvedTarget;

  try {
    const args = ['reset'];
    if (mode === 'soft') args.push('--soft');
    else if (mode === 'hard') args.push('--hard');
    args.push(resolvedTarget.sha);

    runGit(projectRoot, args);
    const newHead = runGit(projectRoot, ['rev-parse', 'HEAD']).slice(0, 7);
    return { ok: true, action: 'reset', mode, target, resolvedCommit: resolvedTarget.sha, newHead, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runGitRevert({ projectRoot, commit, noCommit = false }) {
  const timestamp = new Date().toISOString();
  console.error(`[rks_revert] ${timestamp} commit=${commit} noCommit=${noCommit}`);

  // backlog.feat.git-tools-refuse-option-refspec-range-args: one commit, resolved to its SHA before
  // any git write. A missing commit is refused here too, instead of reaching git as undefined.
  const resolved = resolveSingleCommit(projectRoot, commit, 'commit');
  if (!resolved.ok) return resolved;

  try {
    const args = ['revert', '--no-edit'];
    if (noCommit) args.push('--no-commit');
    args.push(resolved.sha);

    if (noCommit) {
      runGit(projectRoot, args);
    } else {
      // git's prepared `Revert "<subject>"` message is in MERGE_MSG; commit --no-edit keeps it.
      applyAndCommitStamped(
        projectRoot,
        ['revert', '--no-edit', '--no-commit', resolved.sha],
        () => ['commit', '--no-edit', ...provenanceMergeMsgTrailerArgs(projectRoot, { defaultTool: 'rks_revert' })],
        args,
      );
    }

    if (noCommit) {
      return { ok: true, action: 'revert_staged', originalCommit: commit, resolvedCommit: resolved.sha, metadata: { timestamp } };
    }
    const newCommit = runGit(projectRoot, ['rev-parse', 'HEAD']).slice(0, 7);
    return { ok: true, action: 'reverted', originalCommit: commit, resolvedCommit: resolved.sha, newCommit, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runGitTag({ projectRoot, action = 'list', name, message, commit, pattern, productionBranch = 'main' }) {
  const timestamp = new Date().toISOString();
  console.error(`[rks_tag] ${timestamp} action=${action} name=${name || '(none)'}`);

  try {
    switch (action) {
      case 'list': {
        const args = ['tag', '-l'];
        if (pattern) {
          if (typeof pattern !== 'string' || pattern.startsWith('-') || hasControlCharacter(pattern)) {
            return {
              ok: false,
              reason: 'not_a_tag_pattern',
              argument: 'pattern',
              value: pattern,
              error: `pattern ${describeArgumentValue(pattern)} is not an acceptable tag pattern (not a string, starts with -, or contains a control character)`,
              hint: 'Pass pattern as a glob such as v1.* that does not start with -, or omit it to list every tag.',
            };
          }
          args.push(pattern);
        }
        const tags = runGit(projectRoot, args);
        return { ok: true, action: 'list', tags: tags.split('\n').filter(Boolean), metadata: { timestamp } };
      }
      case 'create': {
        if (!name) return { ok: false, error: 'Tag name required' };

        // backlog.feat.git-tools-refuse-option-refspec-range-args: name, message and commit are
        // checked before any git tag spawn. A name a local branch already has is refused, because git
        // resolves refs/tags/<name> before refs/heads/<name> for every unqualified consumer.
        const nameRefusal = refuseTagName(projectRoot, name, { forCreate: true });
        if (nameRefusal) return nameRefusal;
        if (message !== undefined && message !== null && typeof message !== 'string') {
          return {
            ok: false,
            reason: 'not_a_tag_name',
            argument: 'message',
            value: message,
            error: `message ${describeArgumentValue(message)} is not a string, so it cannot be a tag message`,
            hint: 'Pass message as a string, or omit it for a lightweight tag.',
          };
        }
        let resolvedCommit = null;
        if (commit) {
          const resolved = resolveSingleCommit(projectRoot, commit, 'commit');
          if (!resolved.ok) return resolved;
          resolvedCommit = resolved.sha;
        }

        // Branch guard: version tags (v followed by digit) must be on the production branch
        if (/^v\d/.test(name)) {
          const currentBranch = getCurrentBranch(projectRoot);
          if (currentBranch !== productionBranch) {
            return { ok: false, error: `Version tags must be created on ${productionBranch}, currently on ${currentBranch}` };
          }
        }

        const args = ['tag'];
        if (message) args.push('-a', name, `--message=${message}`);
        else args.push(name);
        if (resolvedCommit) args.push(resolvedCommit);
        runGit(projectRoot, args);
        return { ok: true, action: 'create', tag: name, annotated: !!message, metadata: { timestamp } };
      }
      case 'delete': {
        if (!name) return { ok: false, error: 'Tag name required' };
        const nameRefusal = refuseTagName(projectRoot, name, { mustExist: true });
        if (nameRefusal) return nameRefusal;
        runGit(projectRoot, ['tag', '-d', name]);
        return { ok: true, action: 'delete', tag: name, metadata: { timestamp } };
      }
      default:
        return { ok: false, error: `Unsupported tag action: ${action}` };
    }
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runGitCherryPick({ projectRoot, commit, noCommit = false, abort = false }) {
  const timestamp = new Date().toISOString();
  console.error(`[rks_cherry_pick] ${timestamp} commit=${commit || '(abort)'} noCommit=${noCommit}`);

  try {
    if (abort) {
      runGit(projectRoot, ['cherry-pick', '--abort']);
      return { ok: true, action: 'abort', metadata: { timestamp } };
    }

    if (!commit) return { ok: false, error: 'Commit SHA required' };

    // backlog.feat.git-tools-refuse-option-refspec-range-args: one commit, resolved to its SHA. The
    // abort branch above returns first, so an abort is never checked here.
    const resolved = resolveSingleCommit(projectRoot, commit, 'commit');
    if (!resolved.ok) return resolved;

    const args = ['cherry-pick'];
    if (noCommit) args.push('-n');
    args.push(resolved.sha);

    if (noCommit) {
      runGit(projectRoot, args);
    } else {
      // -C reuses the source commit's message and authorship. A source that already carries the
      // line keeps it (still governed provenance) and gets no second one.
      applyAndCommitStamped(
        projectRoot,
        ['cherry-pick', '-n', resolved.sha],
        () => {
          let stamped = false;
          try { stamped = hasProvenanceTrailer(runGit(projectRoot, ["log", "-1", "--format=%B", resolved.sha])); } catch { /* stamp */ }
          return ['commit', '-C', resolved.sha, ...(stamped ? [] : provenanceCommitTrailerArgs({ defaultTool: 'rks_cherry_pick' }))];
        },
        args,
      );
    }

    if (noCommit) {
      return { ok: true, action: 'cherry_pick_staged', sourceCommit: commit, resolvedCommit: resolved.sha, metadata: { timestamp } };
    }
    const newCommit = runGit(projectRoot, ['rev-parse', 'HEAD']).slice(0, 7);
    return { ok: true, action: 'cherry_picked', sourceCommit: commit, resolvedCommit: resolved.sha, newCommit, metadata: { timestamp } };
  } catch (error) {
    if (error.message?.includes('conflict') || error.message?.includes('CONFLICT')) {
      return { ok: false, error: 'Cherry-pick conflict', hasConflict: true, hint: 'Use rks_cherry_pick with abort=true to cancel' };
    }
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runGitRestore({ projectRoot, files, staged = false, source }) {
  const timestamp = new Date().toISOString();
  const fileList = Array.isArray(files) ? files : [files];
  console.error(`[rks_restore] ${timestamp} files=${fileList.join(',')} staged=${staged}`);

  try {
    const args = ['restore'];
    if (staged) args.push('--staged');
    if (source) args.push('--source', source);
    args.push('--', ...fileList);

    runGit(projectRoot, args);
    return { ok: true, action: staged ? 'unstage' : 'restore', files: fileList, source: source || 'HEAD', metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

// First line of a git error, appended to a refusal reason.
function gitDetail(err) {
  const msg = String(err?.message ?? "").trim().split("\n")[0];
  return msg ? `: ${msg}` : "";
}

/**
 * Branch-only ref guard for the deterministic rks_checkout tool
 * (backlog.feat.ops-flow-deterministic-checkout). Returns null when `branch` names an existing
 * LOCAL branch (refs/heads/<branch>); otherwise a structured refusal. It only reads refs.
 */
export function refuseNonLocalBranch(projectRoot, branch) {
  const refuse = (why) => ({
    ok: false,
    reason: "not_a_local_branch",
    branch,
    error: `'${branch}' is not an existing local branch (${why}); rks_checkout accepts only a local branch name, never a commit, tag or remote ref`,
    hint: "Pass the name of an existing local branch. Use rks_git_branch to create one.",
  });
  if (typeof branch !== "string" || branch.trim() === "" || branch.startsWith("-")) return refuse("empty or option-like name");
  try {
    if (runGit(projectRoot, ["check-ref-format", "--branch", branch]) !== branch) return refuse("not a literal branch name");
  } catch (err) {
    // Keep git's own message, so a git failure unrelated to the ref is not misreported.
    return refuse(`not a valid branch name${gitDetail(err)}`);
  }
  try {
    runGit(projectRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch (err) {
    return refuse(`no ref refs/heads/${branch}${gitDetail(err)}`);
  }
  return null;
}

/**
 * Branch-argument guard for tools other than rks_checkout
 * (backlog.feat.git-tools-refuse-option-refspec-range-args). Returns null when `value` names an
 * existing LOCAL branch; otherwise { ok: false, reason: 'not_a_local_branch', argument, value,
 * error, hint } whose error names `tool` and `argument` and never names rks_checkout. A leading +
 * or any : (refspec shapes) is refused here before any spawn; everything else is decided by
 * refuseNonLocalBranch, called unchanged. Synchronous, never throws, only reads refs.
 */
export function refuseNonLocalBranchArgument(projectRoot, value, { tool = "rks_git_push", argument = "branch" } = {}) {
  const refuse = (why) => ({
    ok: false,
    reason: "not_a_local_branch",
    argument,
    value,
    error: `${tool} refused ${argument} ${describeArgumentValue(value)}: ${why}; ${argument} must be the name of one existing local branch, never a refspec, option, commit, tag or remote ref`,
    hint: `Pass ${argument} as the name of one existing local branch, with no refs/heads/ prefix, refspec or option.`,
  });
  if (typeof value === "string" && (value.startsWith("+") || value.includes(":"))) {
    return refuse("a leading + or a : makes it a refspec");
  }
  let base;
  try {
    base = refuseNonLocalBranch(projectRoot, value);
  } catch (err) {
    return refuse(`the local-branch check failed${gitDetail(err)}`);
  }
  if (!base) return null;
  // Keep the reason refuseNonLocalBranch gave, without its rks_checkout wording.
  return refuse(String(base.error).split("; rks_checkout")[0]);
}

/**
 * One-commit guard (backlog.feat.git-tools-refuse-option-refspec-range-args). Returns
 * { ok: true, sha } with the full object name of the one commit `value` names, or
 * { ok: false, reason: 'not_a_single_commit', argument, value, error, hint }. Non-strings, blanks,
 * whitespace, control characters, a leading - or ^, and the range shapes .., ^!, ^@ and ^- are
 * refused before any spawn. Synchronous, never throws: a git failure becomes a refusal.
 */
export function resolveSingleCommit(projectRoot, value, argument = "commit") {
  const refuse = (why) => ({
    ok: false,
    reason: "not_a_single_commit",
    argument,
    value,
    error: `${argument} ${describeArgumentValue(value)} is not a single commit (${why})`,
    hint: `Pass ${argument} as one commit: a full or short SHA, a branch or tag name, or HEAD~N. Never an option or a range.`,
  });
  if (typeof value !== "string") return refuse("not a string");
  if (value.trim() === "") return refuse("empty");
  if (hasWhitespaceOrControl(value)) return refuse("contains whitespace or a control character");
  if (value.startsWith("-") || value.startsWith("^")) return refuse("starts with - or ^, which git reads as an option or an exclusion");
  if (["..", "^!", "^@", "^-"].some((shape) => value.includes(shape))) return refuse("names a range or a set of commits");
  let sha;
  try {
    sha = runGit(projectRoot, ["rev-parse", "--verify", "--quiet", `${value}^{commit}`]);
  } catch (err) {
    return refuse(`does not resolve to a commit${gitDetail(err)}`);
  }
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return refuse("did not resolve to exactly one commit");
  return { ok: true, sha };
}

// How a refused caller value is shown in an error.
function describeArgumentValue(value) {
  return typeof value === "string" ? `'${value}'` : String(value);
}

// True when the string holds a control character (U+0000 to U+001F, or U+007F).
function hasControlCharacter(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasWhitespaceOrControl(value) {
  return /\s/.test(value) || hasControlCharacter(value);
}

// true when the fully qualified ref exists, false when it does not, null when git could not say.
function refExists(projectRoot, ref) {
  try {
    return runGit(projectRoot, ["for-each-ref", "--format=%(refname)", ref]).split("\n").includes(ref);
  } catch {
    return null;
  }
}

// Tag-name guard for runGitTag (module-internal, not a cross-story contract). Returns null for an
// acceptable name, otherwise the not_a_tag_name refusal. forCreate refuses a name that a local
// branch has (or when that cannot be read); mustExist requires refs/tags/<name>.
function refuseTagName(projectRoot, value, { forCreate = false, mustExist = false } = {}) {
  const refuse = (why) => ({
    ok: false,
    reason: "not_a_tag_name",
    argument: "name",
    value,
    error: `name ${describeArgumentValue(value)} is not an acceptable tag name (${why})`,
    hint: forCreate
      ? "Pass name as a valid tag name that does not start with - and that no local branch already has."
      : "Pass name as the name of an existing tag, with no refs/tags/ prefix and no leading -.",
  });
  if (typeof value !== "string" || value.trim() === "") return refuse("empty or not a string");
  if (hasWhitespaceOrControl(value)) return refuse("contains whitespace or a control character");
  if (value.startsWith("-")) return refuse("starts with -, which git reads as an option");
  try {
    runGit(projectRoot, ["check-ref-format", `refs/tags/${value}`]);
  } catch (err) {
    return refuse(`git check-ref-format rejects refs/tags/${value}${gitDetail(err)}`);
  }
  if (forCreate && refExists(projectRoot, `refs/heads/${value}`) !== false) {
    return refuse(`refs/heads/${value} exists or could not be read, and a tag of that name would shadow the branch`);
  }
  if (mustExist && refExists(projectRoot, `refs/tags/${value}`) !== true) {
    return refuse(`no tag refs/tags/${value}, or the tag refs could not be read`);
  }
  return null;
}

export async function runGitCheckout({ projectRoot, branch, force = false, requireLocalBranch = false }) {
  const timestamp = new Date().toISOString();
  console.error(`[rks_checkout] ${timestamp} switching to branch ${branch} force=${force}`);

  try {
    const previousBranch = getCurrentBranch(projectRoot);

    if (requireLocalBranch) {
      const refusal = refuseNonLocalBranch(projectRoot, branch);
      if (refusal) return { ...refusal, previousBranch, metadata: { timestamp } };
    }

    if (previousBranch === branch) {
      return { ok: true, previousBranch, currentBranch: branch, action: "already_on_branch", metadata: { timestamp } };
    }

    if (!force) {
      const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
      if (status.stdout.trim()) {
        return { ok: false, error: "Uncommitted changes - commit or stash first", hint: "Use rks_git_commit to commit, rks_stash to stash, or force=true to discard changes" };
      }
    }

    const localBranches = runGit(projectRoot, ["branch", "--list", branch]);
    const remoteBranches = runGit(projectRoot, ["branch", "-r", "--list", `origin/${branch}`]);

    if (!localBranches.trim() && !remoteBranches.trim()) {
      return { ok: false, error: `Branch '${branch}' does not exist`, hint: "Use rks_git_branch to create a new branch" };
    }

    const args = ["checkout"];
    if (force) args.push("-f");
    args.push(branch);

    runGit(projectRoot, args);

    const currentBranch = getCurrentBranch(projectRoot);

    if (requireLocalBranch && currentBranch !== branch) {
      return { ok: false, reason: "checkout_postcondition_failed", previousBranch, currentBranch, error: `HEAD is '${currentBranch}' after checkout, not branch '${branch}'`, metadata: { timestamp } };
    }

    return { ok: true, previousBranch, currentBranch, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}
