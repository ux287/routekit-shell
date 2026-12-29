---
name: skills-qa
description: |
  Use when a draft story needs test planning before it can be built. Accepts a storyId as
  $ARGUMENTS (e.g. backlog.agents.skills.my-story). Launches the QA Governor in
  story-review mode to add testRequirements and advance the story to phase ready.
user-invocable: true
disable-model-invocation: false
verbosity: heartbeat
---

# QA Governor Skill

This skill implements the **QA Governor** workflow for story review, test planning, and quality gate validation.

## Purpose

The QA Governor operates in story-review mode to:
- Validate story acceptance criteria and test requirements
- Ensure test coverage is adequate and measurable
- Add missing test scenarios
- Advance the story to phase `ready` for build

## Bootstrap Instructions

Launch the QA Governor:

  subagent_type: governor
  max_turns: 10
  prompt:
    You are a QA Governor for projectId routekit-shell. Read your prompt at
    .rks/prompts/governor-qa.md. Replace __PROJECT_ID__ with routekit-shell
    and __PROBLEM_ID__ with $ARGUMENTS. Then execute:

    # Task
    Review story $ARGUMENTS — add testRequirements and advance to ready

If the projectId above is still an unsubstituted template token, resolve it from the projectId declared at the top of `CLAUDE.md`.

## On Return

QA Governor returns `review`: Story now has testRequirements and is at phase `ready`.
Next is the ARCH gate, not Build: after every QA in the batch has returned `ready`, invoke
/arch ONCE with the full storyId list. Build is not launched until ARCH returns `approved`.

QA defect: a QA Governor return other than `passed`, `failed` or `review` (for example a split proposal) is a QA defect, never a route to PO. Re-run QA once on the same story with `passed`, `failed` and `review` spelled out as the allowed statuses, then wait for the user.

QA Governor returns `failed` with `reason: 'qa_incomplete'`: the pass authored and checked part of the story's test planning, recorded the rest under `## QA Progress` in the story, and left it at `draft`. This takes precedence over the generic `failed` route in the Dispatcher's `CLAUDE.md` (On Governor return); this skill file has no generic `failed` route of its own. Re-run QA on the same story without asking while each pass's `remaining` list is shorter than the one before. Never route it to PO and never split the story for it. On `reason: 'qa_no_progress'`, or a `qa_incomplete` whose `remaining` list did not shrink, report the `done` and `remaining` lists and wait for the user.

## Singleton Rule

The QA Governor runs alone. Never launch any other Governor of any type, Research included, while it is running, and wait for every running Governor to complete before launching it. Its story-review init carries a problemId and can check out the base branch underneath a running Governor.
