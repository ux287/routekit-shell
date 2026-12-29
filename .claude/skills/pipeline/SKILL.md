---
name: skills-pipeline
description: |
  Use when the user describes work to build but no backlog story exists yet. Accepts a
  natural-language task description as $ARGUMENTS and runs the full PO → QA → ARCH → Build flow.
  Creates the story, reviews it, passes the ARCH gate, then builds it — all in sequence.
  Use /po instead if you only want story creation without building.
user-invocable: true
disable-model-invocation: false
verbosity: heartbeat
---

# Pipeline Skill

Runs the full PO → QA → ARCH → Build sequence from a task description. All four Governors run
sequentially — never in parallel.

## Purpose

Orchestrates the complete story lifecycle:
- PO Governor creates and scopes the story
- QA Governor adds test requirements and advances to ready
- ARCH Governor reviews the batch and gates Build (approved → arch-approved)
- Build Governor implements and ships

## Instructions

**Step 1 — PO Governor:**

  subagent_type: governor
  max_turns: 10
  prompt:
    You are a PO Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-po.md. Replace __PROJECT_ID__ with routekit-shell.
    Then execute:

    # Task
    $ARGUMENTS

On return: present story summaries to the user. Wait for confirmation before proceeding (except for children of a scope-preserving `decompose` split, which go straight to Step 2 and Step 3; see On Return). If PO returns `needs-user`, show the user PO's scope table and wait; launch no `/qa` (Step 2) until the user answers.

**Step 2 — QA Governor** (for each storyId returned, sequentially):

  subagent_type: governor
  max_turns: 10
  prompt:
    You are a QA Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-qa.md. Replace __PROJECT_ID__ with routekit-shell
    and __PROBLEM_ID__ with <storyId>. Then execute:

    # Task
    Review story <storyId> — add testRequirements and advance to ready

**Step 3 — ARCH Governor** (ONCE, after every QA above has returned `ready`, with the full storyId list):

  subagent_type: governor
  max_turns: 15
  prompt:
    You are an ARCH Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-arch.md. Replace __PROJECT_ID__ with routekit-shell
    and __STORY_IDS__ with <all storyIds, space-separated>. Then execute the ARCH review.

Do not launch Step 4 until ARCH returns `approved` (see On Return).

**Step 4 — Build Governor** (for each storyId, in dependency order, sequentially):

  subagent_type: governor
  max_turns: 100
  prompt:
    You are a Build Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-build.md. Replace __PROJECT_ID__ with routekit-shell
    and __PROBLEM_ID__ with <storyId>. Then execute:

    # Task
    Build story <storyId>

If the projectId above is still an unsubstituted template token, resolve it from the projectId declared at the top of `CLAUDE.md`.

Report progress between builds.

## On Return

- ARCH (Step 3) returns one `stories[]` entry per story plus an aggregate top-level `status`. Route each story by its own `stories[]` entry, never by the aggregate status. A story whose `dependsOn` names a story that is not `approved` waits. A `dependsOn` naming a story that is already implemented (a `backlog.z_implemented.*` note, or phase `integrated`) causes no wait, and a `dependsOn` naming a split original moves to that original's children: the story waits for them instead.
- A story's ARCH `stories[]` entry is `approved`: proceed to Step 4 (Build) for it in dependency order.
- A story's ARCH `stories[]` entry carrying `skipped` (value `'rag_unavailable'`) was not reviewed, whatever its `status`: do not proceed to Step 4 (Build) for it, even when the entry is `approved`, tell the user that ARCH skipped the review because research was unavailable, and wait for user direction. Do not re-run ARCH automatically. A `needs-revision` entry carrying `skipped` keeps the `needs-revision` route, and the user is also told the review was skipped.
- A story's ARCH `stories[]` entry is `needs-revision`: do not proceed to Step 4 (Build) for that story. When the revision preserves the goal the user asked for (including a split or merge ARCH advises), send the story back through Step 1 (PO) with ARCH's findings quoted verbatim, then Step 2 (QA) and Step 3 (ARCH), without asking, and tell the user what is running. Surface every finding with its file/line detail and wait for user direction only when a finding is a product or policy decision (for example loosening a control such as a hook-edit block). Build is never launched before ARCH returns `approved` for that story.
- ARCH entry (or Build return) `decompose`: only when the scope table's added list and dropped list are both empty, launch PO (Step 1) with the proposed split and the original storyId; do not wait for the user to approve the split. For a Build return, the branch check in the sub-bullet below is a precondition of launching PO. Run each child through Step 2 (QA) and Step 3 (ARCH). A `decompose` with anything added or dropped is handled as `needs-user`.
  - Build `decompose` only (the ARCH-entry route is unchanged; ARCH creates no branch): before launching PO, observe the current branch yourself with `git branch --show-current`, because Build may have created a feature branch and PO commits child notes onto whatever branch is checked out. Launch PO only when that branch equals the returned `artifacts.baseBranch`; when it does not, do not launch PO: tell the user which branch the worktree is on and wait. When the return carries no `baseBranch`, do not launch PO: tell the user the current branch (the output of `git branch --show-current`) and that the base branch could not be confirmed, then wait; this wait is deliberate, not a dead route. When `git branch --show-current` prints nothing (detached HEAD) or the command errors, do not launch PO: tell the user the branch could not be determined and wait. A returned `artifacts: { branch: null }` means the branch was not reported; it is not evidence that the worktree is on the base branch. This check applies to a Build `decompose`; a Build `failed` with `story_amendment_required` goes through the generic `failed` route: take a clear in-scope fix for work the user asked for and report afterward, otherwise wait for user direction.
- ARCH entry (or Build return) `needs-user`: show the user the scope table and every finding in the entry, and ask. Launch neither PO nor Build for that story until the user answers.
- PO launched by the `decompose` route above returns `needs-user`: show the user PO's scope table and every finding listed with it, and wait for the user; launch no `/qa` (Step 2) for any child until the user answers.
- Build (Step 4): follow the same Build Governor return handling as /build for each story.

## Singleton Rule

Research, PO and ARCH Governors are open-flow (their init carries no problemId) and may run concurrently with each other, provided each one targets a distinct note filename and topic. Never run two Governors in parallel when either one is a Build, exec, ship, ops or QA Governor, or while an off-rail (guardrails-off) session is active: those run alone, because they mutate the branch or worktree, or (story-flow Build and QA) check out the base branch at init. In that case, wait for each Governor to complete before launching the next. Within this pipeline, QA and Build steps run alone, so run the stages in sequence.
