---
name: memory
description: |
  Save an agent memory as a project-local Dendron note atomically — write → commit → embed,
  commit strictly before embed. Invoked by the Dispatcher when the memory-write redirect
  hook routes a ~/.claude/projects/<slug>/memory/<file>.md Write here. Not part of any
  larger orchestration flow — a memory save is a lightweight Dispatcher-driven operation.
user-invocable: true
disable-model-invocation: false
verbosity: silent
---

# /memory — save an agent memory atomically

Save an agent memory as a project-local Dendron note. Restores the invariant *"nothing
embedded that is not committed"* on the Dispatcher memory-save path.

## When this skill runs

Two invocation paths:

1. **Hook redirect** — the `redirect-edit-to-governor.mjs` memory branch denies a `Write`
   whose target is inside `~/.claude/projects/<slug>/memory/` and emits a `REDIRECT ORDER`
   directing the Dispatcher to invoke `/memory` with the derived slug and the content the
   Write was carrying.

2. **Direct invocation** — `/memory` from the user.

## Arguments

The skill is invoked with two fields:

- `slug` — the memory slug. Derived by the redirect hook from the harness memory
  filename basename without `.md`. Becomes the Dendron note id `memories.<slug>` and the
  on-disk path `notes/memories.<slug>.md`.
- `content` — the memory body markdown.

## Instructions

### Step 1: save the memory via the `rks_memory_save` MCP tool

Launch a Governor for the save (`Task(subagent_type: governor)`), the way every other skill
reaches an MCP workflow tool. No Bash and no shell. `rks_memory_save` needs a Governor session
token (backlog.fix.memory-save-requires-governor-session): it writes and commits a note, and no
tokenless call may write a note. The Governor makes exactly these three MCP calls, substituting
the slug and content from the skill arguments:

1. `mcp__rks__rks_governor_init({ projectId: 'routekit-shell' })` (open flow; keep the returned `token`)
2. the save call below, with `_governorToken: token`
3. `mcp__rks__rks_governor_end({ projectId: 'routekit-shell', _governorToken: token })`, last, on every return path

`mcp__rks__rks_memory_save({ projectId: 'routekit-shell', slug: '<slug>', content: '<content>', _governorToken: token })`

A call with no token, or with a token that is not live, is refused by the server before anything is written.

Optional fields: `title` (defaults to the slug) and `desc`. The tool has no path input;
the project root is resolved from the MCP server's environment, not from `projectId`.

Refusals (returned as `ok: false` with an `error`, nothing written, nothing committed):

- the slug does not match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` or contains `..`
  (dotted slugs such as `2026.10.02.user-pref` are fine);
- the current branch is a protected branch (production/`main`, and the integration branch
  in a three-branch topology). Switch to a working or feature branch and retry.

What the tool does internally (the shared `commitAndEmbedNote` legacy memory form):

1. `writeNoteRaw(notePath, formattedContent, { skipEmbed: true })` — write the note
   atomically, suppressing the write-time auto-embed. The `skipEmbed` flag is the
   wrinkle-handler; without it, `writeNoteRaw` spawns a background embed on write that
   would defeat commit-before-embed by call-ordering alone.
2. `git add <notePath>` — stage the note.
3. `commitAndEmbed(projectRoot, "docs(memory): save <slug>")` — git commit, then embed
   the now-committed file. Commit strictly precedes embed.

### Step 2: report

- **Success** — report the new commit SHA, the note path, and any `ragEmbedWarning`
  returned (the note is committed and durable; only the embed step warned).
- **Refusal** (`ok: false` before writing — invalid slug or protected branch) — report the
  error verbatim. Nothing was written or committed.
- **Commit failure** — report the commit error. The note was written to disk and staged
  but is not committed; no embed ran. Decide whether to retry or unstage.
- **Embed failure after successful commit** — the note is durable in git. Surface the
  embed warning; the index will refresh on the next embed.

## Process mode: triage saved memories (/memory process)

Invoked as `/memory process`. Turns every saved memory that is still open into a recorded disposition, so a memory becomes an enforced rule instead of something a later session has to happen to retrieve. The rules below are the rules the `@routekit/memory` lifecycle core encodes (`selectPending`, `validateDisposition`, `requiresDiffReview`, `applyDisposition`, `closeMemory`, `buildRunRecord`). When that core is installed (in the rks shell repository) and this text disagrees with it, the core is right and this text is the defect. Where the core is not installed (child projects and the public mirror do not ship it), this text is the whole contract.

The Dispatcher runs it through a Research Governor session (`/research`), which reads with provenance and writes memory frontmatter with `dendron_update_field`, reading the note back after each field write. Stories are filed through `/po`.

**Step 1: Select.** List the `memories.*` notes. A memory is pending when its frontmatter `memoryState` is `open` or missing. A memory whose `memoryState` is `proposed`, `kept`, `closed` or `dumped` is not re-triaged. With nothing pending, record the run (Step 7) and stop: a re-run with no new memories changes no memory.

**Step 2: Relate to history.** For each pending memory, query RAG for closed memories (`memoryState: closed`) on the same topic and list their ids in `relatedMemories`. A pending memory that reopens a closed memory's topic is a bug signal against the artifact that the closed memory's `codifiedInto` names.

**Step 3: Check for a bug signal before classifying.** Search the existing rules (CLAUDE.md, governor prompts, skills, hooks, canon notes) for a rule the memory repeats or contradicts. If one exists, or Step 2 found a reopened closed memory, the disposition is `bug-signal`, its `rule` is that rule's path (or the closed memory's `codifiedInto`), and the proposal is a fix story against that rule, not a new rule. Worked example: `memories.system-decides-sequencing-and-splitting` tells the Dispatcher to pass an ARCH split or merge point to the PO Governor, while the CLAUDE.md rule for an ARCH `needs-revision` entry said to surface the findings to the user and wait (until backlog.fix.dispatcher-acts-on-in-scope-governor-returns changed it). Its disposition was `bug-signal` with `rule: CLAUDE.md`.

**Step 4: Classify.** Only when Step 3 found nothing:

- `dump`: no longer true or no longer useful.
- `keep`: memory is the right tool (for example a user preference that no code could check).
- `harden`: build it into the system. Choose the strongest home that fits as `home`: `test`, `code-check`, `hook`, `prompt`, `skill`, `claude-md` or `canon`. Prefer `test` or `code-check` whenever code can check the behaviour.

**Step 5: Propose.** For `bug-signal` and `harden`, file the backlog story through `/po` without asking the user first (phase `draft`; it goes through QA and ARCH, and the user sees it before anything ships), and record its id as `proposal`. When the change touches a governor prompt, a hook or CLAUDE.md (`requiresDiffReview`), the story carries the proposed change as a diff for the user's review. This process never writes a governor prompt, a hook or CLAUDE.md directly.

**Step 6: Record the disposition.** Write onto the memory's frontmatter, one field per write: `memoryState` (`proposed` for `bug-signal` and `harden`, `kept` for `keep`, `dumped` for `dump`), `disposition`, `dispositionHome` (harden), `dispositionRule` (bug-signal), `proposal`, `relatedMemories` and `processedAt`. The memory stays in `notes/`.

**Closing a memory.** When a `proposed` memory's proposal story has shipped (its note is now `backlog.z_implemented.*`), close the memory: set `memoryState: closed`, `status: memory-closed`, `codifiedInto` (the path of the artifact that codified it) and `codifiedAt`. A closed memory is not moved to z_archive and is not deleted. It stays embedded and retrievable. When the `@routekit/memory` core is installed, RAG ranking places it below the artifact it points to, except when it matches an exact phrase in the query: an exact-phrase hit stays at the head of the results. Where the core is absent (child projects and the public mirror do not ship it), closing still records `memoryState`, `status: memory-closed`, `codifiedInto` and `codifiedAt`, and ranking is unchanged: a closed memory is not demoted. Never close a memory without a `codifiedInto` pointer.

**Step 7: Record the run.** Write the run record (`runAt`, `processed`, the count per disposition, and each memory id with its disposition, as `buildRunRecord` shapes it) as the note `memory-runs.<YYYY.MM.DD>`, then report it.

## Design notes

- This skill is NOT part of any larger orchestration flow. A memory save is a lightweight
  Dispatcher-driven operation, not a development task — consistent with the parent
  feature's deliberate design.
- The wrapper composes existing exports — `writeNoteRaw`, `commitAndEmbed`, and
  (transitively) `runRagEmbed`. Thin glue, no reimplementation.
- The `skipEmbed: true` flag on `writeNoteRaw` is added in this story and is the
  wrinkle-handler that makes commit-before-embed achievable.
