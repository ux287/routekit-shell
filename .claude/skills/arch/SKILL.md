---
name: skills-arch
description: |
  Run the ARCH architectural gate review on one or more stories at phase ready.
  Invoked by the Dispatcher after all QAs in a batch complete — before Build.
  Accepts one or more storyIds as $ARGUMENTS (space- or comma-separated).
  Returns one entry per story: approved (proceed to Build), needs-revision (surface
  findings, hold Build), decompose (launch PO with the split, no user wait) or needs-user
  (ask the user), plus an aggregate status.
user-invocable: true
disable-model-invocation: false
verbosity: heartbeat
---

# ARCH Governor Skill

This skill implements the **ARCH Governor** workflow — the mandatory architectural gate between QA and Build.

## Purpose

ARCH reviews one or more stories holistically before any Build is launched. It reads each story note and its target files, applies an 11-item mechanical checklist, and returns a binary verdict. ARCH runs for every story — no skip conditions.

## Bootstrap Instructions

Launch the ARCH Governor:

  subagent_type: governor
  max_turns: 15
  prompt:
    You are an ARCH Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-arch.md. Replace __PROJECT_ID__ with routekit-shell
    and __STORY_IDS__ with $ARGUMENTS. Then execute the ARCH review.

If the projectId above is still an unsubstituted template token, resolve it from the projectId declared at the top of `CLAUDE.md`.

## On Return

ARCH returns one `stories[]` entry per reviewed story plus an aggregate top-level `status`. The Dispatcher routes each story by its own `stories[]` entry, never by the aggregate status.

- **`approved`** (a story's `stories[]` entry): that story cleared. Dispatcher proceeds to `/build` for it in dependency order. Minor findings (informational only) may be noted.
- **Entry carrying `skipped`** (value `'rag_unavailable'`, a story's `stories[]` entry): that story was not reviewed, whatever its `status`. The Dispatcher does not launch `/build` for it, even when the entry is `approved`, tells the user that ARCH skipped the review because research was unavailable, and waits for user direction. It does not re-run ARCH automatically. A `needs-revision` entry carrying `skipped` keeps the `needs-revision` route, and the user is also told the review was skipped.
- **`needs-revision`** (a story's `stories[]` entry): that story has implementation issues. Do NOT launch Build for it until ARCH clears it. When the revision preserves the goal the user asked for (including a split or merge ARCH advises), the Dispatcher sends the story back through PO with ARCH's findings quoted verbatim, then QA and ARCH, without asking, and tells the user what is running. It surfaces the findings with their file/line details and waits for user direction only when a finding is a product or policy decision (for example loosening a control such as a hook-edit block).
- **`decompose`**: the story bundles independent concerns and ARCH proposed a split. Only when the scope table's added list and dropped list are both empty, the Dispatcher launches PO (`/po`) with the proposed split and the original storyId; do not wait for the user. Each child then goes through `/qa`, then `/arch`. A `decompose` with anything added or dropped is handled as `needs-user`.
- **`needs-user`**: the proposed split fails the scope test. The Dispatcher shows the user the scope table and every finding in the entry, and asks. Launch neither PO nor Build for that story until the user answers.
- **PO returns `needs-user`** (the PO launched by the `decompose` route above): the Dispatcher shows the user PO's scope table and every finding listed with it, and waits for the user; launch no `/qa` for any child until the user answers.
- **Dependencies**: an `approved` story whose `dependsOn` names a story that is not `approved` waits; Build it only after that story is approved and built. A `dependsOn` naming a story that is already implemented (a `backlog.z_implemented.*` note, or phase `integrated`) causes no wait, and a `dependsOn` naming a split original moves to that original's children: the story waits for them instead.

## Singleton Rule

Research, PO and ARCH Governors are open-flow (their init carries no problemId) and may run concurrently with each other, provided each one targets a distinct note filename and topic. Never run two Governors in parallel when either one is a Build, exec, ship, ops or QA Governor, or while an off-rail (guardrails-off) session is active: those run alone, because they mutate the branch or worktree, or (story-flow Build and QA) check out the base branch at init. In that case, wait for each Governor to complete before launching the next.
