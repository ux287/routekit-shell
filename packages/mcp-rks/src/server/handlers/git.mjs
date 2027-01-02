/**
 * Git primitives family handlers — moved verbatim from server.mjs (S6 of
 * research.2026.10.05.server-mjs-safe-decomposition).
 * Relative imports resolve to the same module files server.mjs imports (invariant I3); the
 * seven lazy git-tools imports stay lazy and are re-pathed to ../git-tools.mjs, the same file.
 * Schema consts stay in server.mjs (TOOL_ARG_SCHEMAS and the schema-drift guard reference
 * them) and are passed in at registration. rks_git_preflight registers under the imported
 * TOOL_NAME constant, the same one ListTools advertises.
 * Handler contract: see ./registry.mjs. Three handlers (rks_stash, rks_git_commit,
 * rks_git_push) read ctx.governorToken — the request token server.mjs strips from args — and
 * call chain-state helpers imported from shared/governor-token.mjs, per the registry contract.
 * No other handler reads ctx.
 */
import { z } from "zod";
import { loadContext, getBranchConfig } from "../project.mjs";
import { runGitBranch, runGitCommit, runResolveConflict, runGitCheckout, runBranchRepair, runBranchDelete } from "../git-tools.mjs";
import { runGitPush } from "../../tools/git-push.mjs";
import { runGitPreflight, TOOL_NAME as GIT_PREFLIGHT_TOOL } from "../../tools/git-preflight.mjs";
import { coAuthorTrailer, CO_AUTHOR_REJECTED_WARNING } from "../../shared/commit-attribution.mjs";
import { validateToken, advanceStateOnResult, setPendingStash, clearPendingStash } from "../../shared/governor-token.mjs";

export function registerGitHandlers({ registerHandler }, {
  stashSchema,
  restoreSchema,
  resetSchema,
  revertSchema,
  tagSchema,
  cherryPickSchema,
  gitBranchSchema,
  checkoutSchema,
  branchDeleteSchema,
  branchRepairSchema,
  gitCommitSchema,
  gitPushSchema,
}) {
  registerHandler("rks_stash", async (cleanArgs, ctx) => {
    const _governorToken = ctx.governorToken;
    const input = stashSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const { runGitStash } = await import("../git-tools.mjs");
    const stashProjectRoot = context.record.root;
    const res = await runGitStash({
      projectRoot: stashProjectRoot,
      action: input.action,
      message: input.message,
      stashIndex: input.stashIndex,
      includeUntracked: input.includeUntracked
    });
    // Track pending stash for auto-pop guarantee when governor session ends.
    // backlog.fix.stash-handler-pending-stash-gated-on-result: act on the OBSERVED result. A failed
    // save, or a successful one that created no entry (the save exits 0 when there is nothing to
    // stash), arms nothing. A failed or conflicting pop or drop leaves the stash in the list, so
    // pendingStash stays set and the auto-pop cleanup stays registered.
    // backlog.fix.stash-created-detected-by-ref-movement: "created" is runGitStash's stashCreated
    // (refs/stash moved), never git's message text; a result without the field arms nothing. The
    // auto-pop pops the recorded stashSha only, and a not-ok pop throws so endSession reports ok false.
    // Only 'save' creates a stash: stashSchema (server.mjs) admits save/list/apply/pop/drop and
    // runGitStash has no 'push' case, so the former `action === 'push'` disjunct was unreachable.
    const stashOk = res?.ok === true;
    const stashCreated = stashOk && res.stashCreated === true;
    if (_governorToken && validateToken(_governorToken)) {
      if (input.action === 'save' && stashCreated) {
        const recordedStashSha = res.stashSha;
        setPendingStash(_governorToken, async () => {
          const { runGitStash: popStash } = await import("../git-tools.mjs");
          const popRes = await popStash({ projectRoot: stashProjectRoot, action: 'pop', stashSha: recordedStashSha });
          if (popRes?.ok !== true) {
            throw new Error(popRes?.error || `auto-pop of stash ${recordedStashSha} failed`);
          }
          return popRes;
        });
      } else if ((input.action === 'pop' || input.action === 'drop') && stashOk) {
        clearPendingStash(_governorToken);
      }
    }
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_restore", async (cleanArgs, ctx) => {
    const input = restoreSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const { runGitRestore } = await import("../git-tools.mjs");
    const res = await runGitRestore({
      projectRoot: context.record.root,
      files: input.files,
      staged: input.staged,
      source: input.source
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_reset", async (cleanArgs, ctx) => {
    const input = resetSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const { runGitReset } = await import("../git-tools.mjs");
    const res = await runGitReset({
      projectRoot: context.record.root,
      mode: input.mode,
      target: input.target,
      confirm: input.confirm
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_revert", async (cleanArgs, ctx) => {
    const input = revertSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const { runGitRevert } = await import("../git-tools.mjs");
    const res = await runGitRevert({
      projectRoot: context.record.root,
      commit: input.commit,
      noCommit: input.noCommit
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_tag", async (cleanArgs, ctx) => {
    const input = tagSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const { runGitTag } = await import("../git-tools.mjs");
    const branchConfig = getBranchConfig(context.record, context.projectJson);
    const res = await runGitTag({
      projectRoot: context.record.root,
      action: input.action,
      name: input.name,
      message: input.message,
      commit: input.commit,
      pattern: input.pattern,
      productionBranch: branchConfig.production || 'main'
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_cherry_pick", async (cleanArgs, ctx) => {
    const input = cherryPickSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const { runGitCherryPick } = await import("../git-tools.mjs");
    const res = await runGitCherryPick({
      projectRoot: context.record.root,
      commit: input.commit,
      noCommit: input.noCommit,
      abort: input.abort
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_git_branch", async (cleanArgs, ctx) => {
    const input = gitBranchSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const baseBranch = context.projectJson?.baseBranch || "staging";
    const res = await runGitBranch({ projectRoot, name: input.name, type: input.type, baseBranch });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_checkout", async (cleanArgs, ctx) => {
    const input = checkoutSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = await runGitCheckout({ projectRoot, branch: input.branch, force: input.force, requireLocalBranch: true });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  // backlog.feat.ops-flow-deterministic-branch-delete: no LLM; base branch loaded as rks_git_branch does.
  registerHandler("rks_branch_delete", async (cleanArgs, ctx) => {
    const input = branchDeleteSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const baseBranch = context.projectJson?.baseBranch || "staging";
    const cfg = getBranchConfig(context.record, context.projectJson);
    const protectedNames = [cfg.working, cfg.integration, cfg.production].filter(Boolean);
    const res = await runBranchDelete({ projectRoot, branch: input.branch, force: input.force, reason: input.reason, baseBranch, protectedNames });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_branch_repair", async (cleanArgs, ctx) => {
    const input = branchRepairSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = await runBranchRepair({ projectRoot, ...input });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_git_commit", async (cleanArgs, ctx) => {
    const _governorToken = ctx.governorToken;
    const input = gitCommitSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    // Explicit tool-layer opt-in: an OMITTED files keeps the documented all-changes behaviour;
    // files: [] is rejected. stageAll is not in gitCommitSchema, so callers cannot inject it
    // (backlog.fix.git-commit-broad-add-fallback).
    // backlog.fix.bare-commit-refuses-guard-paths: guardScope is internal to runGitCommit (Build exec and
    // rks_ship only). A caller-supplied one is dropped here, whatever the schema passes through, so a bare
    // rks_git_commit can never declare a guard path in scope.
    const commitInput = { ...input };
    delete commitInput.guardScope;
    const commitRes = await runGitCommit({ projectRoot, ...commitInput, stageAll: input.files === undefined });
    const coAuthorRejected = input.coAuthor !== undefined && coAuthorTrailer(input.coAuthor) === "";
    if (coAuthorRejected) console.error(CO_AUTHOR_REJECTED_WARNING);
    const res = coAuthorRejected
      ? { ...commitRes, coAuthorRejected: true, coAuthorWarning: CO_AUTHOR_REJECTED_WARNING }
      : commitRes;
    // Advance ship flow state: init → committed
    if (_governorToken && validateToken(_governorToken)) {
      const resultKey = res.ok ? 'git_commit.ok' : 'git_commit.error';
      advanceStateOnResult(_governorToken, resultKey);
    }
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_git_push", async (cleanArgs, ctx) => {
    const _governorToken = ctx.governorToken;
    const input = gitPushSchema.parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = runGitPush(projectRoot, { branch: input.branch });
    // Advance ship flow state: committed stays committed after push
    if (_governorToken && validateToken(_governorToken)) {
      const resultKey = res.ok ? 'git_push.ok' : 'git_push.error';
      advanceStateOnResult(_governorToken, resultKey);
    }
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler(GIT_PREFLIGHT_TOOL, async (cleanArgs, ctx) => {
    const context = await loadContext(cleanArgs.projectId);
    const projectRoot = context.record.root;
    const res = runGitPreflight(projectRoot, {
      expectedBranch: cleanArgs.expectedBranch,
      autoStash: cleanArgs.autoStash,
      cleanWorktrees: cleanArgs.cleanWorktrees ?? true,
    });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  registerHandler("rks_resolve_conflict", async (cleanArgs, ctx) => {
    const input = z.object({ projectId: z.string(), strategy: z.enum(["ours", "theirs", "abort"]).optional(), files: z.array(z.string()).optional() }).parse(cleanArgs);
    const context = await loadContext(input.projectId);
    const projectRoot = context.record.root;
    const res = await runResolveConflict({ projectRoot, strategy: input.strategy || "theirs", files: input.files || [] });
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });
}
