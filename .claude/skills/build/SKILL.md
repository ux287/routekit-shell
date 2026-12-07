---
name: skills-build
description: |
  Use when the user wants to implement an existing backlog story. Accepts a storyId as
  $ARGUMENTS (e.g. backlog.agents.skills.my-story). Every story passes the ARCH gate first:
  draft runs QA then ARCH then builds; ready runs ARCH then builds; arch-approved builds directly.
  For building from a task description with no existing story, use /po instead.
user-invocable: true
disable-model-invocation: false
verbosity: heartbeat
---

# Build Governor Skill

This skill implements the **Build Governor** workflow for story implementation, test execution, and quality validation.

## Purpose

The Build Governor manages the implementation phase by:
- Executing the story's test requirements
- Implementing changes to satisfy acceptance criteria
- Running tests and validating results
- Shipping via PR on success

## Bootstrap Instructions

1. Check the story phase from $ARGUMENTS (the storyId). No branch reaches Build without ARCH approval:
   - If phase is `draft`: QA (step 2), then ARCH (step 3), then Build (step 4).
   - If phase is `ready`: ARCH (step 3), then Build (step 4).
   - If phase is `arch-approved`: Build (step 4) directly.
   - A story at phase `arch-approved` whose `## ARCH Guidance` body is `SKIPPED: RAG unavailable` was not reviewed: do not launch Build for it, tell the user that ARCH skipped the review because research was unavailable, and wait for user direction. Do not re-run ARCH automatically.

2. QA Governor (only if draft) — launch and wait for completion:

  subagent_type: governor
  max_turns: 10
  prompt:
    You are a QA Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-qa.md. Replace __PROJECT_ID__ with routekit-shell
    and __PROBLEM_ID__ with $ARGUMENTS. Then execute:

    # Task
    Review story $ARGUMENTS — add testRequirements and advance to ready

3. ARCH Governor (if draft or ready) — launch and wait for completion:

  subagent_type: governor
  max_turns: 15
  prompt:
    You are an ARCH Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-arch.md. Replace __PROJECT_ID__ with routekit-shell
    and __STORY_IDS__ with $ARGUMENTS. Then execute the ARCH review.

   ARCH returns one `stories[]` entry per story plus an aggregate top-level `status`. Route this story by its own `stories[]` entry, never by the aggregate status:
   - `approved`: proceed to step 4. If the story's `dependsOn` names a story that is not `approved`, it waits until that story is approved and built. A `dependsOn` naming a story that is already implemented (a `backlog.z_implemented.*` note, or phase `integrated`) causes no wait, and a `dependsOn` naming a split original moves to that original's children: the story waits for them instead.
   - An entry carrying `skipped` (value `'rag_unavailable'`) was not reviewed, whatever its `status`: do not proceed to step 4 for it, even when the entry is `approved`, tell the user that ARCH skipped the review because research was unavailable, and wait for user direction. Do not re-run ARCH automatically. A `needs-revision` entry carrying `skipped` keeps the `needs-revision` route, and the user is also told the review was skipped.
   - `needs-revision`: Do NOT launch Build. When the revision preserves the goal the user asked for (including a split or merge ARCH advises), send the story back through PO (`/po`) with ARCH's findings quoted verbatim, then `/qa` and `/arch`, without asking, and tell the user what is running. Surface every finding with its file/line detail and wait for user direction only when a finding is a product or policy decision (for example loosening a control such as a hook-edit block).
   - `decompose`: only when the scope table's added list and dropped list are both empty, launch PO (`/po`) with the proposed split and this storyId; do not wait for the user. Each child then goes through `/qa`, then `/arch`. With anything added or dropped, handle it as `needs-user`.
   - `needs-user`: show the user the scope table and every finding in the entry, and ask. Do NOT launch PO or Build until the user answers.

4. Build Governor:

  subagent_type: governor
  max_turns: 100
  prompt:
    You are a Build Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-build.md. Replace __PROJECT_ID__ with routekit-shell
    and __PROBLEM_ID__ with $ARGUMENTS. Then execute:

    # Task
    Build story $ARGUMENTS

If the projectId above is still an unsubstituted template token, resolve it from the projectId declared at the top of `CLAUDE.md`.

## On Return

- `complete`: Report artifacts (branch, PR, files changed).
- `failed` with testsFailed true: Report diagnostics — show partialDiffPath,
  refinementSuggestions, attempts. When the user asked for this story to be built and the diagnostics name a clear in-scope fix (a story amendment, re-ARCH, a rebuild, a test-isolation fix), take the recommended fix without presenting an option menu and report the outcome at the end. Wait for user direction only when no clear in-scope fix exists or the fix needs human sign-off (for example an `enforcement_modification` review block).
- `failed`: Report error. Suggest /telemetry for diagnostics. Do NOT auto-create replacement stories. When the failure names a clear in-scope fix for work the user already asked for, take it and report afterward; otherwise wait for user direction.
- `decompose`: Build found independent concerns and proposed a split (rare; it means ARCH missed a bundling). The branch check in the sub-bullet below is a precondition of launching PO for this Build return. When the scope table's added list and dropped list are both empty and the branch check passes, launch PO (`/po`) with the proposed split and this storyId, and do not wait for the user to approve the split; each child PO creates then goes straight through `/qa`, then `/arch`, before any Build. When either list is not empty, do not launch PO: handle it as `needs-user` (show the user the scope table and ask).
  - Build `decompose` only (the ARCH-entry route is unchanged; ARCH creates no branch): before launching PO, observe the current branch yourself with `git branch --show-current`, because Build may have created a feature branch and PO commits child notes onto whatever branch is checked out. Launch PO only when that branch equals the returned `artifacts.baseBranch`; when it does not, do not launch PO: tell the user which branch the worktree is on and wait. When the return carries no `baseBranch`, do not launch PO: tell the user the current branch (the output of `git branch --show-current`) and that the base branch could not be confirmed, then wait; this wait is deliberate, not a dead route. When `git branch --show-current` prints nothing (detached HEAD) or the command errors, do not launch PO: tell the user the branch could not be determined and wait. A returned `artifacts: { branch: null }` means the branch was not reported; it is not evidence that the worktree is on the base branch. This check applies to a Build `decompose`; a Build `failed` with `story_amendment_required` goes through the generic `failed` route: take a clear in-scope fix for work the user asked for and report afterward, otherwise wait for user direction.
- `needs-user`: show the user the scope table and ask. Do NOT launch PO until the user answers.
- PO launched by the `decompose` route above returns `needs-user`: show the user PO's scope table and every finding listed with it, and wait for the user; launch no `/qa` for any child until the user answers.

## Singleton Rule

The Build Governor runs alone. Never launch any other Governor of any type, Research included, while it is running, and wait for every running Governor to complete before launching it. It creates a branch, edits the worktree and commits, and its story-flow init can check out the base branch, so a concurrent Governor's note commit could land on the wrong branch.
