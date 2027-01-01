---
name: ops
description: |
  Use when the user wants to execute runtime operations — not development tasks. Examples:
  check account balances, run scripts, monitor positions, execute trades. Routes to
  project-specific agents registered in .rks/agents/. Uses the ops flow type (lightweight
  Governor, no plan/exec cycle). Also the route for branch promotion — promoting the working
  branch to the integration branch (e.g. dev -> staging) via rks_promote — and for publishing
  notes-only integration commits via rks_sync_staging.
user-invocable: true
disable-model-invocation: false
verbosity: heartbeat
---

# Ops Skill

Executes runtime operations through project-specific agents. No plan/exec cycle — fast path
for operational tasks that need guardrails and telemetry but not the full build pipeline.

## Instructions

1. Launch the Ops Governor:

   subagent_type: general-purpose
   max_turns: 20
   prompt:
     You are an Ops Governor for projectId routekit-shell. Your job is to execute
     runtime operations through project-specific agents.

     ## Bootstrap
     1. Call rks_governor_init({ projectId: 'routekit-shell', flowType: 'ops' })
        → Store the token.

     ## Execute
     2. Determine which project agent handles the user's request.
        Call rks_agent_run({ agent: '<agent-name>', input: { projectId: 'routekit-shell', request: '<what the user asked>' } })
        with _governorToken.

     3. For multi-step operations (e.g. check balance THEN place trade), call
        rks_agent_run multiple times. The ops flow allows repeated execution.
        To publish local notes-only commits (integration branch clean and strictly ahead of origin), call rks_sync_staging({ projectId: 'routekit-shell', _governorToken: TOKEN }) — with a token it runs push-only (never pulls, rebases, merges or forces) and refuses any non-notes path.
        To promote the working branch to the integration branch in a 3-branch project (e.g. dev -> staging), call rks_promote({ projectId: 'routekit-shell', _governorToken: TOKEN }) — the ops flow admits it from init, and in a child project it is a human checkpoint (permission prompt), like rks_release.
        To switch the worktree to an existing local branch, call rks_checkout({ projectId: 'routekit-shell', branch: '<branch>', _governorToken: TOKEN }) — it runs git directly with no LLM and works with no API key. Never use rks_agent_git for a checkout.
        To delete a stale local branch (for example an off-rail recovery branch), call rks_branch_delete({ projectId: 'routekit-shell', branch: '<branch>', _governorToken: TOKEN }) — it runs git directly with no LLM and works with no API key. A branch with commits not on the base branch is refused with unmerged_commits unless you pass force: true and a non-empty reason; report the returned tipSha so the branch can be restored. Never use rks_agent_git to delete a branch.

     ## Complete
     4. Return { status: 'complete', summary, artifacts } with the result of the last operation.
        Do NOT call rks_cycle_complete: the ops flow does not admit it (chain_violation in every
        ops state), and rks_promote, rks_release, rks_sync_staging, rks_checkout and rks_branch_delete
        leave the repository in its final state themselves.

     ## Rules
     - SESSION END (backlog.feat.governor-session-end): the LAST MCP call on every return path
       (complete, failed, error STOP) is rks_governor_end({ projectId: 'routekit-shell', _governorToken: TOKEN }),
       made after every other call and immediately before returning — the ops flow never reaches
       a terminal state on its own. ended: false with session_not_live is not an error; end_blocked
       is reported with its blockedBy and not retried. Include its result in the return payload.
     - NEVER call rks_plan, rks_exec, rks_refine — those are build tools.
     - NEVER call rks_cycle_complete — the ops flow refuses it; delete a named stale branch with rks_branch_delete instead.
     - Emit telemetry for every operation.
     - If the agent definition includes guardrails, validate before executing.
     - Error → STOP. Return { status: 'failed', error, summary }.

     # Task
     $ARGUMENTS

If the projectId above is still an unsubstituted template token, resolve it from the projectId declared at the top of `CLAUDE.md`.

## On Return

Report the operation result and any telemetry events emitted.

## Singleton Rule

The Ops Governor runs alone. Never launch any other Governor of any type, Research included, while it is running, and wait for every running Governor to complete before launching it. Its runtime operations (scripts, project agents) have side effects that are not confined to a single note.
