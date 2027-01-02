import { runGit, getCurrentBranch } from "../utils/git.mjs";
import { assertNotProtectedBranch } from "../server/branch-protection.mjs";
import { refuseNonLocalBranchArgument } from "../server/git/git-core.mjs";

/**
 * MCP tool: rks_git_push
 *
 * Push a branch to origin. Accepts projectId and optional branch
 * (defaults to current branch). Used by the Ship Governor after
 * commit to push the feature branch before creating a PR.
 */

export const TOOL_NAME = "rks_git_push";

export const TOOL_DESCRIPTION = "Push a branch to origin remote";

export const INPUT_SCHEMA = {
  type: "object",
  properties: {
    projectId: {
      type: "string",
      description: "Project identifier from registry",
    },
    branch: {
      type: "string",
      description: "Branch to push (defaults to current branch if omitted)",
    },
    _governorToken: {
      type: "string",
      description: "Governor session token for authorization",
    },
  },
  required: ["projectId"],
};

/**
 * Push a branch to origin.
 * @param {string} projectRoot - Project root directory
 * @param {{ branch?: string }} opts - Options
 * @returns {{ ok: boolean, branch: string, remote: string, error?: string }}
 */
export function runGitPush(projectRoot, { branch } = {}) {
  const resolvedBranch = branch || getCurrentBranch(projectRoot);

  // backlog.feat.git-tools-refuse-option-refspec-range-args: only the literal name of one existing
  // local branch reaches the protection check and git. A refspec (HEAD:main, +x, :main), an option
  // (--all) or the detached-HEAD fallback (HEAD) is refused here, before any git push runs.
  const refusal = refuseNonLocalBranchArgument(projectRoot, resolvedBranch, { tool: "rks_git_push", argument: "branch" });
  if (refusal) return refusal;

  // Safety: don't push protected branches directly
  assertNotProtectedBranch(projectRoot, resolvedBranch);

  try {
    // Fully qualified on both sides: the remote ref written is the branch the protection check saw,
    // never a same-named tag, and push.default or remote.origin.push cannot redirect it.
    runGit(projectRoot, ["push", "origin", `refs/heads/${resolvedBranch}:refs/heads/${resolvedBranch}`]);
    return { ok: true, branch: resolvedBranch, remote: "origin" };
  } catch (e) {
    return { ok: false, branch: resolvedBranch, remote: "origin", error: e.message };
  }
}
