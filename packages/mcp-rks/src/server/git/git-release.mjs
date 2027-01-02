// Release & ops git operations — staging merge, release, sync, conflict, promote, repair.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ensureTelemetryStorage } from "@routekit/telemetry";
import { loadContext, getBranchConfig } from "../project.mjs";
import { updateField, resolveNotesDir } from "../../dendron.mjs";
import { advancePhase } from "../../workflow/auto-phase.mjs";
import { loadPublishProfiles, publish } from "../publish.mjs";
import {
  runGit,
  getCurrentBranch,
  VALID_UNLINKED_REASONS,
} from "./git-utils.mjs";
import { ghPrView } from "../gh-tools.mjs";
import { isPlannerNoteId } from "../../shared/planner-note.mjs";
import { buildSquashTrailerBlock } from "../exec-provenance.mjs";
import { provenanceTrailerLine, provenanceMergeMessageArgs, provenanceMergeMsgTrailerArgs } from "../../shared/commit-provenance.mjs";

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

// ANSI escape stripper — runRelease's CI-diagnostic path (rawTail) needs clean
// text. Standard ansi-regex pattern; no external dep so this file stays tree-shake
// safe. Exported for unit-test pinning per backlog.feat.release-skill-diagnoses-ci-failures.
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;
export function stripAnsi(s) {
  return typeof s === "string" ? s.replace(ANSI_REGEX, "") : "";
}

// Parse `gh run view <id> --log-failed` stdout into structured diagnostics.
// gh emits one tab-delimited record per log line: <job>\t<step>\t<timestamp>\t<content>
// failingJob/failingStep come from the FIRST emitted record (gh orders by job+step).
// failingTests are extracted via vitest's `FAIL <file>` marker; supports both
// "FAIL  path/file.test.mjs" (bare) and "FAIL  path > suite > test" (descriptive) forms.
// rawTail is the LAST 50 non-empty content lines, ANSI-stripped.
export function parseGhLogFailedOutput(rawStdout) {
  const cleaned = stripAnsi(rawStdout || "");
  const lines = cleaned.split("\n").filter((l) => l.length > 0);
  let failingJob = null;
  let failingStep = null;
  if (lines.length > 0) {
    const firstParts = lines[0].split("\t");
    if (firstParts.length >= 2) {
      failingJob = firstParts[0] || null;
      failingStep = firstParts[1] || null;
    }
  }
  const failingTests = [];
  // Match vitest FAIL lines. Anchored by \bFAIL\b followed by whitespace, then a
  // path ending in .test.{mjs,js,ts} or .spec.{mjs,js,ts}. Optional `> ... > name`.
  const FAIL_RE = /\bFAIL\b\s+([^\s>\t]+\.(?:test|spec)\.(?:mjs|js|ts|cjs|mts|cts))(?:\s*>\s*([^\t\n]+?))?(?=$|\s{2,}|\t)/g;
  for (const line of lines) {
    // gh prefixes each line with `<job>\t<step>\t<ts>\t`. Slice to the content
    // segment to avoid false-positive matches on job names containing "FAIL".
    const tabParts = line.split("\t");
    const content = tabParts.length >= 4 ? tabParts.slice(3).join("\t") : line;
    FAIL_RE.lastIndex = 0;
    let m;
    while ((m = FAIL_RE.exec(content)) !== null) {
      failingTests.push({ file: m[1], test: (m[2] || "").trim() || null });
    }
  }
  // Tail of the content-only lines (drop the tab prefix when present) so the
  // tail is human-readable, not gh's metadata-prefixed form.
  const contentLines = lines.map((line) => {
    const parts = line.split("\t");
    return parts.length >= 4 ? parts.slice(3).join("\t") : line;
  });
  const rawTail = contentLines.slice(-50);
  return { failingJob, failingStep, failingTests, rawTail };
}

// Run `gh run view <id> --log-failed` and shape the result into a `diagnostics`
// object suitable for inclusion in the rks_release tool response. Returns
// `{ runId, runUrl, failingJob, failingStep, failingTests, rawTail }` on success
// or `{ error, ...optional rawTail }` on subprocess failure (ENOENT, auth fail,
// timeout). Production timeout: 60s — gh log fetches can be sizable.
export function fetchCiDiagnostics({ projectRoot, runId, runUrl, spawn = spawnSync }) {
  const result = spawn(
    "gh",
    ["run", "view", String(runId), "--log-failed"],
    { cwd: projectRoot, encoding: "utf8", timeout: 60_000 },
  );
  if (result.error && result.error.code === "ENOENT") {
    return { error: `gh CLI unavailable; check the run manually at ${runUrl}` };
  }
  // spawnSync sets `signal` to "SIGTERM" when killed by the timeout option on
  // POSIX, and result.error may be set with code ETIMEDOUT depending on Node ver.
  if (result.signal === "SIGTERM" || (result.error && result.error.code === "ETIMEDOUT")) {
    return { error: `gh run view timed out after 60s; check the run manually at ${runUrl}` };
  }
  if (result.status !== 0) {
    // Auth failure (gh: Not Found / authentication required), invalid run id, etc.
    const stderrText = stripAnsi((result.stderr || "").toString());
    const rawTail = stderrText.split("\n").filter(Boolean).slice(-50);
    return {
      error: `gh run view failed (status ${result.status}); check the run manually at ${runUrl}`,
      rawTail,
    };
  }
  const parsed = parseGhLogFailedOutput(result.stdout || "");
  return { runId, runUrl, ...parsed };
}

/**
 * backlog.feat.exec-plan-commit-linkage (AC5): read the PR's commit messages for the squash body.
 * ONE direct spawnSync of `gh pr view <n> --json commits` with an explicit timeout. Three distinct
 * outcomes, never conflated: applied (trailers found), none_found (read ok, no provenance
 * trailers), read_failed (spawn error, timeout, non-zero exit, unparseable stdout, or no commits
 * array). A failed read is never reported as none_found.
 */
export function readSquashTrailers({ projectRoot, prNum, timeoutMs = 30_000 }) {
  let error = null;
  let messages = null;
  try {
    const r = spawnSync("gh", ["pr", "view", String(prNum), "--json", "commits"], { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
    if (!r) {
      error = "gh pr view returned no result";
    } else if (r.error) {
      error = r.error.message || String(r.error);
    } else if (r.signal) {
      error = `gh pr view terminated by signal ${r.signal}`;
    } else if (r.status !== 0) {
      error = `gh pr view exited ${r.status}${String(r.stderr || "").trim() ? `: ${String(r.stderr).trim()}` : ""}`;
    } else {
      let parsed;
      try {
        parsed = JSON.parse(r.stdout || "");
      } catch (e) {
        error = `could not parse gh pr view output: ${e.message}`;
      }
      if (!error) {
        if (!parsed || !Array.isArray(parsed.commits)) {
          error = "gh pr view output has no commits array";
        } else {
          messages = parsed.commits.map((c) => [c?.messageHeadline || "", c?.messageBody || ""].join("\n\n"));
        }
      }
    }
  } catch (e) {
    error = e?.message || String(e);
  }
  if (error) return { status: "read_failed", lines: [], error, block: "" };
  const block = buildSquashTrailerBlock(messages);
  if (!block) return { status: "none_found", lines: [], error: null, block: "" };
  return { status: "applied", lines: block.split("\n"), error: null, block };
}

// backlog.fix.ship-merge-gh-git-spawns-unbounded: runStagingMerge bounds every gh/git spawn. A killed
// spawn at or before gh pr merge is a named failure (timeout_at: <step>); a killed post-merge local step
// is recorded and logged but does not undo a merge that already happened on origin.
const STAGING_MERGE_GH_TIMEOUT_MS = 60_000;
const STAGING_MERGE_GIT_NETWORK_TIMEOUT_MS = 60_000;
const STAGING_MERGE_GIT_LOCAL_TIMEOUT_MS = 30_000;

function stagingMergeSpawnTimedOut(r) {
  if (!r) return false;
  if (r.error && r.error.code === "ETIMEDOUT") return true;
  return r.status === null && Boolean(r.signal);
}

export async function runStagingMerge({ projectRoot, prNumber = null, problemId = null, reason = null, projectId = "unknown" }) {
  const timestamp = new Date().toISOString();
  const collector = ensureTelemetryStorage(projectRoot);
  try {
    if (!problemId && !reason) {
      return { ok: false, error: "Either problemId or reason is required", hint: `Provide problemId to link to a backlog story, or reason for unlinked merges. Valid reasons: ${VALID_UNLINKED_REASONS.join(", ")}` };
    }
    if (reason && !VALID_UNLINKED_REASONS.includes(reason)) {
      return { ok: false, error: `Invalid reason '${reason}'. Valid reasons: ${VALID_UNLINKED_REASONS.join(", ")}` };
    }

    const featureBranch = getCurrentBranch(projectRoot);
    let prNum = prNumber;
    if (!prNum) {
      const view = spawnSync("gh", ["pr", "view", "--json", "number"], { cwd: projectRoot, encoding: "utf8", timeout: STAGING_MERGE_GH_TIMEOUT_MS });
      if (stagingMergeSpawnTimedOut(view)) {
        return { ok: false, error: `gh pr view (PR-number lookup) timed out after ${STAGING_MERGE_GH_TIMEOUT_MS}ms`, timeout_at: "gh_pr_view", timeoutMs: STAGING_MERGE_GH_TIMEOUT_MS };
      }
      if (view.status !== 0) return { ok: false, error: "No PR found for current branch" };
      prNum = JSON.parse(view.stdout).number;
    }

    const prView = ghPrView({ projectRoot, prNumber: prNum });
    if (!prView.ok) return { ok: false, error: `Failed to fetch PR checks: ${prView.error}` };
    const checks = prView.pr.checks;
    if (checks.length === 0) {
      collector.emit("staging.merge.no_ci", projectId, { prNumber: prNum, warning: "No CI checks configured — proceeding without CI gate" });
    } else {
      // Gate on the NORMALIZED booleans. Both filters previously compared a CheckRun literal
      // against a value that may have come from the StatusContext vocabulary: a green
      // StatusContext read as "still running" at the first filter, and would have read as
      // "failed" at the second, because a StatusContext has no `conclusion` at all. Fixing
      // either filter alone just moves the failure to the other one.
      const running = checks.filter((c) => !c.completed);
      if (running.length > 0) return { ok: false, error: "CI checks still running", checks };
      const failed = checks.filter((c) => !c.passed);
      if (failed.length > 0) return { ok: false, error: "CI checks failed", checks };
    }

    // AC5: the squash rewrites the commit, so the provenance trailers (Story / Plan-Hash / Run-Id)
    // are re-emitted in the squash body. A failed read does NOT block the merge (user decision 4):
    // it is volunteered in the return value and the log, never reported as "no trailers".
    const squashRead = readSquashTrailers({ projectRoot, prNum });
    if (squashRead.status === "read_failed") {
      console.error(`[rks_staging_merge] could not read commits for PR #${prNum}; squash carries no provenance trailers: ${squashRead.error}`);
    }
    const squashTrailers = { status: squashRead.status, lines: squashRead.lines, error: squashRead.error };
    const mergeArgs = ["pr", "merge", String(prNum), "--squash", "--delete-branch"];
    // backlog.feat.commit-provenance-trailer AC8: --body is ALWAYS passed, so every squash commit
    // carries exactly one Rks-Provenance line. With re-emitted trailers it joins their final
    // paragraph; otherwise (none_found / read_failed) it is the whole body, which replaces GitHub's
    // default squash body. squashTrailers.lines keeps only the re-emitted Story/Plan-Hash/Run-Id lines.
    const provenanceLine = provenanceTrailerLine({ defaultTool: "rks_staging_merge" });
    const squashBody = squashRead.status === "applied" ? `${squashRead.block}\n${provenanceLine}` : provenanceLine;
    mergeArgs.push("--body", squashBody);
    const merge = spawnSync("gh", mergeArgs, { cwd: projectRoot, encoding: "utf8", timeout: STAGING_MERGE_GH_TIMEOUT_MS });
    if (stagingMergeSpawnTimedOut(merge)) {
      // The merge outcome on origin is unknown; do not run the local post-merge steps as if merged.
      return { ok: false, error: `gh pr merge timed out after ${STAGING_MERGE_GH_TIMEOUT_MS}ms; merge outcome on origin is unknown`, timeout_at: "gh_pr_merge", timeoutMs: STAGING_MERGE_GH_TIMEOUT_MS, mergeOutcome: "unknown", prNumber: prNum, hint: `The merge may have happened. Before any retry, run: gh pr view ${prNum} --json state,mergeCommit` };
    }
    if (merge.status !== 0) return { ok: false, error: merge.stderr || "merge failed" };
    // Post-merge local steps are independent best-effort steps: the merge already happened on origin,
    // so a timeout here is recorded and logged, and the remaining steps still run.
    const postMergeTimeouts = [];
    const postMergeStep = (step, args, timeoutMs) => {
      const r = spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
      if (stagingMergeSpawnTimedOut(r)) {
        postMergeTimeouts.push({ timeout_at: step, timeoutMs, error: `git ${args.join(" ")} timed out after ${timeoutMs}ms` });
        console.error(`[rks_staging_merge] post-merge step ${step} timed out after ${timeoutMs}ms (PR #${prNum} is already merged on origin)`);
      }
      return r;
    };
    postMergeStep("git_checkout", ["checkout", "staging"], STAGING_MERGE_GIT_LOCAL_TIMEOUT_MS);
    postMergeStep("git_pull", ["pull"], STAGING_MERGE_GIT_NETWORK_TIMEOUT_MS);
    let localBranchDeleted = false;
    if (featureBranch && featureBranch !== "staging" && featureBranch !== "main") {
      const del = postMergeStep("git_branch_d", ["branch", "-d", featureBranch], STAGING_MERGE_GIT_LOCAL_TIMEOUT_MS);
      localBranchDeleted = del?.status === 0;
    }
    // backlog.fix.rungit-and-backup-git-spawns-unbounded: the PR is already merged, so a timed-out
    // commit-id read is recorded like the other post-merge steps, never reported as a failed merge.
    let commitId = null;
    try {
      commitId = runGit(projectRoot, ["rev-parse", "--short", "HEAD"]);
    } catch (err) {
      if (err?.timedOut !== true) throw err;
      postMergeTimeouts.push({ timeout_at: "git_rev_parse", timeoutMs: err.timeoutMs, error: err.message });
      console.error(`[rks_staging_merge] post-merge step git_rev_parse timed out after ${err.timeoutMs}ms (PR #${prNum} is already merged on origin)`);
    }
    let phaseUpdated = false;
    if (problemId) {
      try {
        // R1.3-followup: route through advancePhase('ship') instead of direct
        // updateField. advancePhase validates the executed → integrated transition
        // and emits telemetry. Defensive: if the story is already past executed
        // (e.g., re-merge of an already-integrated story), log and continue —
        // the git merge has already succeeded and shouldn't be reversed.
        const advanceResult = await advancePhase(projectRoot, problemId, "ship", projectId);
        if (advanceResult.ok) {
          phaseUpdated = true;
        } else {
          console.error(`[rks_staging_merge] phase update failed: ${advanceResult.error}`);
        }
      } catch (err) {
        console.error(`[rks_staging_merge] phase update failed: ${err.message}`);
      }
    }

    collector.emit("pr.merged", projectId, { prNumber: prNum, commitId, problemId: problemId || null, reason: reason || null, mode: problemId ? "linked" : "unlinked" });

    if (reason && !problemId) {
      collector.emit("merge.unlinked", projectId, { prNumber: prNum, commitId, reason, hint: "Merge without story linkage - requires human approval in child projects" });
    }

    return { ok: true, merged: true, commitId, prNumber: prNum, backlogUpdated: false, phaseUpdated, localBranchDeleted, squashTrailers, ...(postMergeTimeouts.length > 0 ? { postMergeTimeouts } : {}), metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

// Transition every backlog story currently at phase `integrated` to `released`,
// stamping `releasedIn`. Shared by the fresh-release path and the resume path.
// R1.3-followup: phase write now routes through advancePhase (which validates
// the integrated → released transition and emits telemetry). The regex stays
// as the DISCOVERY mechanism; the WRITE goes through the state-machine helper.
// The releasedIn metadata is still a direct updateField (metadata, not phase).
// See notes/research.2026.06.13.integrated-implemented-released-arc.md §7.
/**
 * Is this commit subject the bump commit a prior release run wrote?
 *
 * EXACT `MAJOR.MINOR.PATCH`, and nothing else. The previous test was `(.+)`, which
 * admitted every `chore(release): ` subject — including the rescue commits written by hand
 * after earlier releases left transitions uncommitted, whose verbatim subjects are
 * `chore(release): record v0.52.0 story phase transitions left uncommitted by rks_release`
 * and `chore(release): chore(release): record v0.52.1 story phase transition left
 * uncommitted by rks_release`. With one of those at the integration HEAD, the captured
 * TEXT became `newVersion`: the bump would be skipped, `git tag -a v<that text>` would fail
 * because a tag name cannot contain spaces or colons, and the guarded rollback would then
 * `git reset --hard HEAD~1` and delete the rescue commit.
 *
 * @returns {string|null} the version, or null when this is not a bump commit.
 */
export function isReleaseBumpSubject(subject) {
  if (typeof subject !== "string") return null;
  const match = subject.match(/^chore\(release\): (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

/**
 * Commit the transitioned notes on the integration branch, on a path where they cannot
 * join the bump commit (the resume paths, where that commit already exists).
 *
 * The subject must NOT be readable as a bump by isReleaseBumpSubject — a release commit
 * that a later run mistakes for an interrupted bump is the defect AC9 exists to close.
 *
 * @returns {{ok: boolean, error?: string}}
 */
function commitTransitions(projectRoot, storyIds, newVersion, stagePaths = null) {
  // backlog.fix.release-archives-live-integrated-notes: stage the paths transitionIntegratedStories
  // returned (an archived note contributes its removed live path and its new archived path).
  const paths = stagePaths || storyIds.map((id) => path.join("notes", `${id}.md`));
  const add = spawnSync("git", ["add", ...paths], { cwd: projectRoot, encoding: "utf8" });
  if (add.status !== 0) return { ok: false, error: (add.stderr || add.stdout || "git add failed").trim() };
  const message = `chore(story): mark ${storyIds.length} story note(s) released in ${newVersion}`;
  const commit = spawnSync("git", ["commit", "-m", message, "-m", "[skip ci]", "-m", provenanceTrailerLine({ defaultTool: "rks_release" })], { cwd: projectRoot, encoding: "utf8" });
  if (commit.status !== 0) return { ok: false, error: (commit.stderr || commit.stdout || "git commit failed").trim() };
  return { ok: true };
}

/**
 * Does this dirty working tree hold ONLY stranded release transitions?
 *
 * A release that transitioned notes without committing them leaves exactly this residue:
 * modified `notes/backlog.*.md` files whose only change is the phase moving to `released`
 * plus a `releasedIn` stamp. The bare "Working tree not clean" refusal could not tell that
 * apart from ordinary uncommitted work, so the operator was told nothing about the state
 * the previous release itself created.
 *
 * REFUSES, never repairs. Auto-committing here would sweep whatever else sits in the tree
 * into a release commit, so any path that does not match — one unrelated file is enough —
 * falls through to the generic refusal.
 *
 * `diffFor` must report changes against HEAD, not just unstaged ones: a transition that was
 * already `git add`ed shows NOTHING in a worktree-only diff, and an empty diff is refused.
 *
 * @returns {{stranded: true, notes: string[]}|null}
 */
export function classifyDirtyTree(porcelain, diffFor) {
  const lines = String(porcelain || "").split("\n").filter(Boolean);
  if (lines.length === 0) return null;
  const notes = [];
  // The exact porcelain XY codes a modification produces: staged, unstaged, or both.
  // Anything else — an add, a delete, a rename, an untracked file — is not transition
  // residue, and `MM` is listed explicitly rather than admitted by a loose prefix test.
  const MODIFIED = new Set(["M ", " M", "MM"]);
  for (const line of lines) {
    const filePath = line.slice(3).trim();
    if (!/^notes\/backlog\..*\.md$/.test(filePath)) return null;
    if (!MODIFIED.has(line.slice(0, 2))) return null;
    const diff = String(diffFor(filePath) || "");
    const changed = diff
      .split("\n")
      .filter((l) => (l.startsWith("+") || l.startsWith("-")) && !/^(\+\+\+|---)/.test(l));
    if (changed.length === 0) return null;
    const onlyTransition = changed.every((l) =>
      /^[+-]phase:\s*["']?(integrated|released)["']?\s*$/.test(l) || /^[+-]releasedIn:/.test(l),
    );
    if (!onlyTransition) return null;
    notes.push(filePath);
  }
  return notes.length > 0 ? { stranded: true, notes } : null;
}

/**
 * Does this dirty working tree hold an INTERRUPTED release archive?
 * backlog.fix.release-archives-live-integrated-notes
 *
 * A release that archived a live note and stopped before committing leaves a pair: the live
 * `notes/backlog.<rest>.md` deleted and `notes/backlog.z_implemented.<rest>.md` added or
 * untracked (or, once staged, the two reported as one rename). classifyDirtyTree is deliberately
 * NOT widened to admit it: the archived note also carries `id` and `status` rewrites, and
 * auto-committing it would bypass review. This recognises the pair so the refusal can name it.
 *
 * Recognised only when at least one pair exists and every other dirty path is a stranded
 * transition classifyDirtyTree admits; anything else returns null (the generic refusal).
 * REFUSES, never repairs.
 *
 * @returns {{pairs: {live: string, archived: string}[], notes: string[]}|null}
 */
export function classifyInterruptedArchive(porcelain, diffFor) {
  const lines = String(porcelain || "").split("\n").filter(Boolean);
  if (lines.length === 0) return null;
  const LIVE_RE = /^notes\/backlog\.(?!z_implemented\.)(.+)\.md$/;
  const ARCHIVED_RE = /^notes\/backlog\.z_implemented\.(.+)\.md$/;
  const DELETED = new Set([" D", "D "]);
  const ADDED = new Set(["??", "A ", "AM", " A"]);
  const deleted = new Map(); // rest -> line
  const added = new Map(); // rest -> line
  const pairs = [];
  const rest = [];
  for (const line of lines) {
    const code = line.slice(0, 2);
    const filePath = line.slice(3).trim();
    if (code[0] === "R") {
      const [from, to] = filePath.split(" -> ").map((p) => (p || "").trim());
      const l = LIVE_RE.exec(from || "");
      const a = ARCHIVED_RE.exec(to || "");
      if (l && a && l[1] === a[1]) { pairs.push({ live: from, archived: to }); continue; }
      return null;
    }
    const l = LIVE_RE.exec(filePath);
    if (l && DELETED.has(code)) { deleted.set(l[1], line); continue; }
    const a = ARCHIVED_RE.exec(filePath);
    if (a && ADDED.has(code)) { added.set(a[1], line); continue; }
    rest.push(line);
  }
  for (const [key, line] of deleted) {
    if (added.has(key)) {
      pairs.push({ live: `notes/backlog.${key}.md`, archived: `notes/backlog.z_implemented.${key}.md` });
      added.delete(key);
    } else {
      rest.push(line);
    }
  }
  for (const line of added.values()) rest.push(line);
  if (pairs.length === 0) return null;
  let strandedNotes = [];
  if (rest.length > 0) {
    const stranded = classifyDirtyTree(rest.join("\n"), diffFor);
    if (!stranded) return null;
    strandedNotes = stranded.notes;
  }
  return { pairs, notes: [...pairs.flatMap((p) => [p.live, p.archived]), ...strandedNotes] };
}

/** Remove one pair of surrounding single or double quotes from a frontmatter scalar. */
function unquoteFrontmatterValue(raw) {
  const v = raw.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) return v.slice(1, -1);
  return v;
}

/**
 * The value of a top-level `key:` in a frontmatter block (`head`, the text between the `---`
 * fences), or null when the key is absent. A YAML block-scalar header (`|` or `>`, optionally
 * with a chomping indicator and/or an indentation digit) reads the following more-indented
 * lines and collapses them to ONE line: each line trimmed, empty lines dropped, joined by a
 * single space; an empty block is null. Any other value is unquoted by unquoteFrontmatterValue.
 * backlog.fix.release-notes-coverage-review-followups
 */
function readFrontmatterScalar(head, key) {
  const lines = head.split(/\r?\n/);
  const prefix = `${key}:`;
  const idx = lines.findIndex((l) => l.startsWith(prefix));
  if (idx === -1) return null;
  const raw = lines[idx].slice(prefix.length);
  const value = raw.trim();
  if (!/^[|>](?:[+-]?[1-9]?|[1-9][+-])$/.test(value)) return unquoteFrontmatterValue(value);
  const body = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "") continue;
    if (!/^[ \t]/.test(l)) break;
    body.push(l.trim());
  }
  return body.length > 0 ? body.join(" ") : null;
}

/**
 * The stories a release would transition: every notes/backlog.*.md note whose frontmatter phase is integrated,
 * in fs.readdirSync order, as [{ storyId, title, desc }] (title / desc null when absent).
 * READ-ONLY: writes nothing, spawns nothing. A missing notes directory yields [].
 * backlog.feat.release-notes-account-for-released-stories — the notes gate and the transitions
 * both read this one list, so the predicted set and the transitioned set cannot differ.
 */
export function listReleaseCandidates(projectRoot) {
  const notesDir = resolveNotesDir(projectRoot);
  if (!fs.existsSync(notesDir)) return [];
  const candidates = [];
  const noteFiles = fs.readdirSync(notesDir).filter(f => f.startsWith("backlog.") && f.endsWith(".md") && !isPlannerNoteId(f));
  for (const file of noteFiles) {
    const content = fs.readFileSync(path.join(notesDir, file), "utf8");
    // phase, title and desc are read from the top-level frontmatter block only, never from the
    // note body: a story's own @@SEARCH/@@REPLACE text can hold a column-0 `phase:` line.
    // backlog.fix.release-candidates-phase-read-from-frontmatter
    const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) continue;
    const head = fm[1];
    if (readFrontmatterScalar(head, "phase") !== "integrated") continue;
    // A block-scalar title / desc is collapsed to one line (readFrontmatterScalar).
    // releaseNotesGroup is present only when the frontmatter carries it, as the raw value read;
    // buildReleaseNotesBrief validates it. backlog.feat.release-notes-brief-and-leak-gate
    const group = readFrontmatterScalar(head, "releaseNotesGroup");
    candidates.push({
      storyId: file.replace(/\.md$/, ""),
      title: readFrontmatterScalar(head, "title"),
      desc: readFrontmatterScalar(head, "desc"),
      ...(group !== null ? { releaseNotesGroup: group } : {}),
    });
  }
  return candidates;
}

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

// backlog.feat.release-notes-brief-and-leak-gate — the deterministic half of the release notes.
// The brief is the exact list a writer works from; the leak gate refuses published text that
// carries a story id or a denylisted term. The denylist names no one in code: it is configured.
export const RELEASE_NOTES_GROUPS = ["Added", "Changed", "Fixed", "Internal"];
const STORY_ID_TOKEN_RE = /\bbacklog(?:\.[A-Za-z0-9_][A-Za-z0-9_-]*){2,}/g;
const DENYLIST_ENV_KEY = "RKS_RELEASE_NOTES_DENYLIST";

/** Every story-id token in `text`, as [{ id, line }] (1-based line), in text order. */
export function findStoryIds(text) {
  const hits = [];
  String(text || "").split(/\r?\n/).forEach((l, i) => {
    for (const m of l.matchAll(STORY_ID_TOKEN_RE)) hits.push({ id: m[0], line: i + 1 });
  });
  return hits;
}

/**
 * Every denylist hit in `text`, case-insensitive, as [{ source, index, line }]. Never carries the
 * term itself, so a hit can be reported and logged without republishing it.
 */
export function findDeniedTerms(text, terms) {
  const hits = [];
  const lines = String(text || "").split(/\r?\n/).map((l) => l.toLowerCase());
  for (const t of terms || []) {
    const needle = t.term.toLowerCase();
    lines.forEach((l, i) => { if (l.includes(needle)) hits.push({ source: t.source, index: t.index, line: i + 1 }); });
  }
  return hits;
}

const denylistInvalid = (denylistSource, denylistProblem, detail) => ({
  ok: false,
  reason: "release_notes_denylist_invalid",
  denylistSource,
  denylistProblem,
  error: `The release-notes denylist from ${denylistSource} is invalid (${denylistProblem}${detail ? `: ${detail}` : ""}). Fix it before releasing. Nothing was changed.`,
});

/** Comma-separated terms; blank entries dropped. A set value with no terms is invalid. */
function parseDenylistValue(value, source) {
  const parts = String(value).split(",").map((t) => t.trim()).filter((t) => t !== "");
  if (parts.length === 0) return denylistInvalid(source, "no_terms", `${DENYLIST_ENV_KEY} is set but names no term`);
  return { ok: true, terms: parts.map((term, index) => ({ term, source, index })) };
}

/**
 * The release-notes denylist, unioned from the project config `releaseNotes.denylist`, the
 * RKS_RELEASE_NOTES_DENYLIST environment value, and the same key in the project's gitignored .env.
 * Returns { ok: true, terms: [{ term, source, index }] } or a release_notes_denylist_invalid
 * refusal naming the source and the problem, never a term. No source is ever silently skipped:
 * an unreadable or unparseable .env, a malformed config list and a set source with no terms all
 * refuse. An absent denylist is { ok: true, terms: [] }.
 */
/**
 * A .env value: a quoted value keeps everything inside its quotes; an unquoted value drops a
 * trailing inline comment (a `#` at the start or after whitespace), so `a, b # note` is `a, b`
 * and `synth#term` keeps its `#`. The comment is stripped before trimming, so `KEY= # note` is
 * empty. backlog.fix.release-notes-denylist-review-followups
 */
function envValue(raw) {
  const quoted = /^\s*(["'])(.*)\1\s*$/.exec(raw);
  if (quoted) return quoted[2];
  return raw.replace(/(^|\s)#.*$/, "").trim();
}

export function loadReleaseNotesDenylist(projectRoot, projectJson = null, env = process.env) {
  const terms = [];
  let pj = projectJson;
  if (!pj) {
    const pjPath = path.join(projectRoot, ".rks", "project.json");
    if (fs.existsSync(pjPath)) {
      // The parse error's message is never carried: JSON.parse quotes the offending text, which
      // can be a denylisted term. backlog.fix.release-notes-denylist-review-followups
      try { pj = JSON.parse(fs.readFileSync(pjPath, "utf8")); } catch { return denylistInvalid("project.json", "unparseable", "the file is not valid JSON"); }
    }
  }
  const listed = pj && isPlainObject(pj.releaseNotes) ? pj.releaseNotes.denylist : undefined;
  if (listed !== undefined) {
    if (!Array.isArray(listed)) return denylistInvalid("project.json", "not_an_array", "releaseNotes.denylist must be an array of non-empty strings");
    for (let i = 0; i < listed.length; i++) {
      if (typeof listed[i] !== "string") return denylistInvalid("project.json", "non_string_entry", `entry ${i} is not a string`);
      if (listed[i].trim() === "") return denylistInvalid("project.json", "blank_entry", `entry ${i} is blank`);
      terms.push({ term: listed[i].trim(), source: "project.json", index: i });
    }
  }
  if (env && env[DENYLIST_ENV_KEY] !== undefined) {
    const parsed = parseDenylistValue(env[DENYLIST_ENV_KEY], "env");
    if (!parsed.ok) return parsed;
    terms.push(...parsed.terms);
  }
  const envPath = path.join(projectRoot, ".env");
  if (fs.existsSync(envPath)) {
    let text;
    try { text = fs.readFileSync(envPath, "utf8"); } catch (e) { return denylistInvalid(".env", "unreadable", e?.code || "read failed"); }
    const lines = text.split(/\r?\n/);
    let value;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l === "" || l.startsWith("#")) continue;
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=(.*)$/.exec(l);
      if (!m) return denylistInvalid(".env", "unparseable", `line ${i + 1} is not KEY=VALUE`);
      if (m[1] === DENYLIST_ENV_KEY) value = envValue(m[2]);
    }
    if (value !== undefined) {
      const parsed = parseDenylistValue(value, ".env");
      if (!parsed.ok) return parsed;
      terms.push(...parsed.terms);
    }
  }
  return { ok: true, terms };
}

const defaultReleaseNotesGroup = (storyId) => {
  const type = String(storyId).replace(/^backlog\.(?:z_implemented\.)?/, "").split(".")[0];
  if (type === "feat") return "Added";
  if (type === "fix") return "Fixed";
  return "Internal";
};

/**
 * The notes brief: [{ group, items }] in RELEASE_NOTES_GROUPS order, empty groups omitted, items
 * sorted by storyId. Each item is { storyId, group, title, desc, leaks, position } plus
 * invalidReleaseNotesGroup when the frontmatter value is not one of the four groups. `leaks` lists
 * every story id and denylist hit in the title/desc ({ kind: 'storyId', id, field } or
 * { kind: 'deniedTerm', source, index, field }); the writer must rephrase each. storyId is for
 * coverage only and never belongs in the text. `position` is the 1-based input position.
 */
export function buildReleaseNotesBrief(candidates, terms = []) {
  const items = (candidates || []).map((c, i) => {
    const title = typeof c.title === "string" ? c.title.trim() : "";
    const desc = typeof c.desc === "string" ? c.desc.trim() : "";
    const raw = c.releaseNotesGroup;
    const valid = typeof raw === "string" && RELEASE_NOTES_GROUPS.includes(raw.trim());
    const group = valid ? raw.trim() : defaultReleaseNotesGroup(c.storyId);
    const leaks = [];
    for (const [field, text] of [["title", title], ["desc", desc]]) {
      for (const h of findStoryIds(text)) leaks.push({ kind: "storyId", id: h.id, field });
      for (const h of findDeniedTerms(text, terms)) leaks.push({ kind: "deniedTerm", source: h.source, index: h.index, field });
    }
    const item = { storyId: c.storyId, group, title: title || null, desc: desc || null, leaks, position: i + 1 };
    if (raw !== undefined && !valid) item.invalidReleaseNotesGroup = raw;
    return item;
  });
  return RELEASE_NOTES_GROUPS
    .map((group) => ({ group, items: items.filter((it) => it.group === group).sort((a, b) => (a.storyId < b.storyId ? -1 : a.storyId > b.storyId ? 1 : 0)) }))
    .filter((g) => g.items.length > 0);
}

/** `text` with every story-id token and denylisted term removed, so a draft passes the leak gate. */
function scrubLeaks(text, terms) {
  let out = text.replace(STORY_ID_TOKEN_RE, "a related story");
  for (const t of terms || []) {
    const escaped = t.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "gi"), "(withheld)");
  }
  return out;
}

/**
 * A drafted notes text rendered from the brief: for each non-empty group a `### <Group>` line and
 * one `- <line>` bullet per item, groups separated by one empty line, no trailing newline; `""`
 * for no candidates. A bullet is `<title>: <desc>`, `<desc>`, `<title>`, or `Untitled story <n>`
 * (n = 1-based input position). Story ids and denylisted terms are scrubbed, so the draft passes
 * the leak gate; `coverage` maps each storyId to its own bullet minus the leading `- `, so text
 * plus coverage pass the coverage check by construction. Returned only by a dry run.
 */
export function draftReleaseNotes(candidates, terms = []) {
  const coverage = {};
  const blocks = buildReleaseNotesBrief(candidates, terms).map(({ group, items }) => {
    const bullets = items.map((it) => {
      let phrase;
      if (it.title && it.desc) phrase = `${it.title}: ${it.desc}`;
      else if (it.title) phrase = it.title;
      else if (it.desc) phrase = it.desc;
      else phrase = `Untitled story ${it.position}`;
      phrase = scrubLeaks(phrase, terms);
      coverage[it.storyId] = phrase;
      return `- ${phrase}`;
    });
    return [`### ${group}`, ...bullets].join("\n");
  });
  return { text: blocks.join("\n\n"), coverage };
}

/**
 * The leak-gate refusal for a text about to be published, or null when it is clean. Story ids are
 * refused first (each named with its line); denylist hits are identified by source, entry index
 * and line, never by the term.
 */
function leakRefusal(storyIdLeaks, deniedTerms, what) {
  if (storyIdLeaks.length > 0) {
    return {
      ok: false, reason: "release_notes_story_id", storyIdLeaks,
      error: `The ${what} contains ${storyIdLeaks.length} story id(s): ${storyIdLeaks.map((h) => `${h.id} (line ${h.line})`).join(", ")}. Story ids are never published; rephrase those lines for users. Nothing was changed.`,
    };
  }
  if (deniedTerms.length > 0) {
    return {
      ok: false, reason: "release_notes_denied_term", deniedTerms,
      error: `The ${what} contains ${deniedTerms.length} denylisted term occurrence(s): ${deniedTerms.map((h) => `${h.source} entry ${h.index} on line ${h.line}`).join(", ")}. Remove them before releasing. Nothing was changed.`,
    };
  }
  return null;
}

/** Shape check for notesCoverage / notesExclusions. Returns null when valid, else { reason, error }. */
function validateNotesCoverageInputs(notesCoverage, notesExclusions) {
  if (notesCoverage !== null && notesCoverage !== undefined) {
    const ok = isPlainObject(notesCoverage) &&
      Object.entries(notesCoverage).every(([k, v]) => typeof k === "string" && k !== "" && typeof v === "string" && v.trim() !== "");
    if (!ok) {
      return { reason: "notes_coverage_invalid", error: "notesCoverage is invalid: it must be an object mapping each storyId (non-empty) to a non-empty phrase that occurs in changelog. Nothing was changed." };
    }
  }
  if (notesExclusions !== null && notesExclusions !== undefined) {
    let ok = Array.isArray(notesExclusions);
    const seen = new Set();
    if (ok) {
      for (const e of notesExclusions) {
        if (!isPlainObject(e) || typeof e.storyId !== "string" || e.storyId === "" || typeof e.reason !== "string" || e.reason.trim() === "" || seen.has(e.storyId)) { ok = false; break; }
        seen.add(e.storyId);
      }
    }
    if (!ok) {
      return { reason: "notes_exclusions_invalid", error: "notesExclusions is invalid: it must be an array of { storyId: '<non-empty>', reason: '<non-empty reason>' } with no storyId repeated. Nothing was changed." };
    }
  }
  if (isPlainObject(notesCoverage) && Array.isArray(notesExclusions)) {
    const both = notesExclusions.map((e) => e.storyId).filter((id) => Object.prototype.hasOwnProperty.call(notesCoverage, id));
    if (both.length > 0) {
      return { reason: "notes_coverage_invalid", error: `notesCoverage is invalid: ${both.join(", ")} ${both.length === 1 ? "is" : "are"} both mapped in notesCoverage and listed in notesExclusions. A story is covered or excluded, not both. Nothing was changed.` };
    }
  }
  return null;
}

/**
 * The accounting of a fresh release's notes against its candidates. Pure: no I/O.
 * unknownStories: input ids (coverage keys, then exclusion ids) that are not candidates.
 * unaccountedStories / phrasesNotFound: over the candidates, in candidate order.
 */
function evaluateNotesCoverage(candidates, notes, notesCoverage, notesExclusions) {
  const coverage = isPlainObject(notesCoverage) ? notesCoverage : {};
  const exclusions = Array.isArray(notesExclusions) ? notesExclusions : [];
  const candidateIds = new Set(candidates.map((c) => c.storyId));
  const unknownCoverage = Object.keys(coverage).filter((id) => !candidateIds.has(id));
  const unknownExclusions = exclusions.map((e) => e.storyId).filter((id) => !candidateIds.has(id));
  const excludedIds = new Set(exclusions.map((e) => e.storyId));
  const unaccountedStories = [];
  const phrasesNotFound = [];
  for (const { storyId } of candidates) {
    if (excludedIds.has(storyId)) continue;
    if (!Object.prototype.hasOwnProperty.call(coverage, storyId)) { unaccountedStories.push(storyId); continue; }
    const phrase = coverage[storyId].trim();
    if (!notes.includes(phrase)) {
      unaccountedStories.push(storyId);
      phrasesNotFound.push({ storyId, phrase });
    }
  }
  const excludedStories = exclusions.map((e) => ({ storyId: e.storyId, reason: e.reason.trim() }));
  return { unknownCoverage, unknownExclusions, unaccountedStories, phrasesNotFound, excludedStories };
}

/**
 * Advances every release candidate to released and records releasedIn. `failures`, when given,
 * receives storyId -> reason for each candidate whose transition failed, so the release result
 * can name the reason (backlog.fix.release-candidates-phase-read-from-frontmatter).
 *
 * backlog.fix.release-archives-live-integrated-notes — the release is the backstop for the
 * archive ship is meant to do: a transitioned candidate still at a live `backlog.*` path is
 * archived with archiveShippedStory, in the same commit as its transition. The helper is loaded
 * LAZILY (story-ship.mjs -> git-tools.mjs -> git/git-release.mjs is a module cycle) and only when
 * a live candidate exists. Its observed result is reported, never assumed: an existing archived
 * twin is never overwritten (archiveConflicts), and a failed archive leaves the transition at the
 * live path (archiveFailures).
 *
 * @returns {{ releasedStories: string[], stagePaths: string[], archived: {storyId: string, from: string, to: string}[],
 *   archiveConflicts: {storyId: string, existing: string}[], archiveFailures: {storyId: string, error: string}[] }}
 *   releasedStories keeps the candidates' pre-archive ids; stagePaths are repo-relative and hold
 *   both the old and new path of an archived note (adding the removed old path stages its deletion).
 */
async function transitionIntegratedStories(projectRoot, newVersion, projectId = "unknown", failures = null) {
  const notesDir = resolveNotesDir(projectRoot);
  const releasedStories = [];
  const stagePaths = [];
  const archived = [];
  const archiveConflicts = [];
  const archiveFailures = [];
  const rel = (p) => path.relative(projectRoot, p);
  let archiveShippedStory = null;
  // The ids come from the read-only candidate scan, so what the notes gate accounted for and
  // what is transitioned are the same set, in the same order.
  for (const { storyId: problemId } of listReleaseCandidates(projectRoot)) {
    try {
      const advanceResult = await advancePhase(projectRoot, problemId, "release", projectId);
      if (!advanceResult.ok) {
        console.error(`[rks_release] failed to update ${problemId}: ${advanceResult.error}`);
        if (failures) failures[problemId] = String(advanceResult.error || "advancePhase returned ok: false");
        continue;
      }
      updateField(notesDir, problemId, "releasedIn", newVersion);
      releasedStories.push(problemId);
    } catch (err) {
      console.error(`[rks_release] failed to update ${problemId}: ${err.message}`);
      if (failures) failures[problemId] = String(err && err.message ? err.message : err);
      continue;
    }
    const notePath = path.join(notesDir, `${problemId}.md`);
    if (isArchivedStoryId(problemId)) {
      stagePaths.push(rel(notePath));
      continue;
    }
    if (!archiveShippedStory) ({ archiveShippedStory } = await import("../story-ship.mjs"));
    let outcome;
    try {
      outcome = archiveShippedStory({ projectRoot, notesDir, problemId });
    } catch (err) {
      // The helper is documented never to throw; a throw is still reported, not swallowed.
      outcome = { archived: false, error: String(err && err.message ? err.message : err), oldPath: notePath };
    }
    if (outcome && outcome.archived) {
      stagePaths.push(rel(outcome.oldPath), rel(outcome.newPath));
      // backlog.fix.planner-note-moves-with-archived-story: the planner-note move rides in the
      // same commit as the story. The old path is staged only when git tracks it, because staging
      // a path that is neither on disk nor in the index fails the whole add, and the release
      // fails closed on that.
      if (outcome.plannerNote) {
        const plannerOld = rel(outcome.plannerNote.oldPath);
        const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", plannerOld], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 }).status === 0;
        if (tracked) stagePaths.push(plannerOld);
        stagePaths.push(rel(outcome.plannerNote.newPath));
      }
      // A failed planner-note move does not fail the archive, but the entry reports it.
      archived.push({
        storyId: problemId, from: rel(outcome.oldPath), to: rel(outcome.newPath),
        ...(outcome.plannerNoteError ? { plannerNoteError: outcome.plannerNoteError } : {}),
      });
    } else if (outcome && outcome.skipped) {
      stagePaths.push(rel(notePath));
      archiveConflicts.push({ storyId: problemId, existing: rel(outcome.newPath) });
    } else {
      // A failed archive: the transition (and whatever the helper wrote before it failed) sits
      // at the live path. newPath does not exist, so only the live path is staged.
      const error = String((outcome && outcome.error) || "archiveShippedStory returned no result");
      console.error(`[rks_release] failed to archive ${problemId}: ${error}`);
      stagePaths.push(rel(notePath));
      archiveFailures.push({ storyId: problemId, error });
    }
  }
  return { releasedStories, stagePaths, archived, archiveConflicts, archiveFailures };
}

/** True when a backlog story id is already at the archived `backlog.z_implemented.*` prefix. */
function isArchivedStoryId(storyId) {
  return String(storyId).startsWith("backlog.z_implemented.");
}

/** The archived `backlog.z_implemented.*` id of a live `backlog.*` story id. */
function archivedStoryIdOf(storyId) {
  return String(storyId).replace(/^backlog\./, "backlog.z_implemented.");
}

/**
 * The archives a release WOULD perform, for the dry run: per live candidate, the
 * backlog.z_implemented path it would move to, or the existing twin that blocks it. READ-ONLY.
 */
function predictReleaseArchives(projectRoot, candidates) {
  const notesDir = resolveNotesDir(projectRoot);
  const rel = (p) => path.relative(projectRoot, p);
  const archived = [];
  const archiveConflicts = [];
  for (const { storyId } of candidates || []) {
    if (isArchivedStoryId(storyId)) continue;
    const from = path.join(notesDir, `${storyId}.md`);
    const to = path.join(notesDir, `${archivedStoryIdOf(storyId)}.md`);
    if (fs.existsSync(to)) archiveConflicts.push({ storyId, existing: rel(to) });
    else archived.push({ storyId, from: rel(from), to: rel(to) });
  }
  return { archived, archiveConflicts, archiveFailures: [] };
}

/** One warning line per failed archive, for the release result. */
function archiveFailureWarning(archiveFailures) {
  if (!archiveFailures || archiveFailures.length === 0) return null;
  const named = archiveFailures.map((f) => `${f.storyId} (${f.error})`).join(", ");
  return (
    `${archiveFailures.length} released note(s) could not be archived to backlog.z_implemented and were ` +
    `released at their live path: ${named}. The helper may have rewritten their id and status before failing.`
  );
}

/**
 * Paths CI is configured to ignore (.github/workflows/ci.yml `paths-ignore`).
 *
 * A push touching only these produces NO CI run, by design — which is why
 * "no run for this commit" cannot simply block, and equally cannot simply pass.
 * Kept as prefixes/exact names; `**` globs are matched as prefixes.
 */
export const CI_IGNORED_PATH_PREFIXES = [
  "package.json",
  "CHANGELOG.md",
  "notes/research.",
  "notes/backlog.",
  "notes/canon.",
  "notes/decision.",
  "notes/z_archive.",
  "notes/how-to.",
  "notes/scratch.",
  "notes/ideas.",
  "notes/design.",
  "notes/notes.",
  ".rks/project.json",
  ".rks/active-scope.json",
];

function isCiIgnored(file) {
  return CI_IGNORED_PATH_PREFIXES.some(p => file === p || file.startsWith(p));
}

// backlog.feat.release-skip-stale-ci — how many of the newest candidates are queried one commit at
// a time (one gh run list per commit). backlog.fix.release-ci-gate-long-notes-tail: older candidates
// are read from one branch-wide query instead, so this no longer bounds how far back CI is consulted.
const MAX_CI_CANDIDATES = 25;
// backlog.fix.release-ci-gate-long-notes-tail — how many CI-ignored-only first-parent commits the
// local candidate walk may cross before refusing. Every PO/QA/ARCH Governor commits story notes to
// the integration branch, so a normal day exceeds 25. Local git only; a sanity bound, not a norm.
const MAX_CI_WALK = 500;
// How many of the CI workflow's newest runs on the integration branch the branch-wide query reads.
const MAX_CI_RUNS = 100;
// How far a committer clock may run ahead of GitHub's before a commit time stops proving that a
// full branch-wide page reaches back past every run of that commit. A larger value is stricter.
const CI_CLOCK_SKEW_MS = 10 * 60_000;

// backlog.fix.release-resume-ci-gate-lockstep-bump-deadlock — the files a `chore(release): X.Y.Z`
// bump commit may change and still be exempted from needing its own CI run (it carries [skip ci],
// so none can ever exist). Exact names, matched with ===, never as prefixes. package-lock.json is
// admitted, not required. Deliberately NOT added to CI_IGNORED_PATH_PREFIXES: outside an exempt
// HEAD bump commit, a change to any of these sub-package manifests or the lockfile is CI-relevant.
export const RELEASE_BUMP_COMMIT_FILES = [
  "package.json",
  "packages/mcp-rks/package.json",
  "packages/cli/package.json",
  "CHANGELOG.md",
  "package-lock.json",
];

// Declared ABOVE evaluateCiGate on purpose: tests slice evaluateCiGate's source up to the next
// `export`, so no helper may land inside that window.
function resolveCiWorkflow(value) {
  if (value === undefined) return { ok: true, name: "CI" };
  if (typeof value !== "string" || !value.trim()) {
    return {
      ok: false,
      error: `Invalid ciWorkflow in .rks/project.json (${JSON.stringify(value)}): it must be a non-empty string naming the CI workflow (default "CI"). Refusing to release without a verdict.`,
    };
  }
  return { ok: true, name: value.trim() };
}

function describeCiVerdict(run, candidate, candidateCount) {
  const fields = {
    run: {
      databaseId: run.databaseId ?? null,
      workflowName: run.workflowName ?? null,
      event: run.event ?? null,
      headSha: run.headSha ?? null,
      createdAt: run.createdAt ?? null,
    },
    candidate,
    candidateCount,
  };
  const text = `run ${fields.run.databaseId} (${fields.run.workflowName}, ${fields.run.event}, ${String(fields.run.headSha || "").slice(0, 8)}, ${fields.run.createdAt}) matched candidate ${candidate.slice(0, 8)} of ${candidateCount}`;
  return { fields, text };
}

/**
 * True when `url` points at a GitHub host (github.com or a github.* enterprise
 * host). The single source of the GitHub-remote predicate: the release CI gate
 * applies it to the whole `git remote -v` output (a substring test), and
 * runShip (git-ship.mjs) applies it to origin's URL to decide PR vs local merge.
 * backlog.feat.rks-ship-local-merge-on-non-github-remote.
 */
export function isGitHubRemoteUrl(url) {
  return /github\.com|github\./i.test(String(url ?? ""));
}

/**
 * Decide whether CI has actually verified the commit about to be released.
 *
 * FAILS CLOSED. Every path that cannot produce a verdict returns ok:false with a
 * distinct reason — an unreachable `gh`, a timeout, unparseable output, or no
 * run at all. The previous implementation treated all four as "proceed".
 *
 * THE RANGE ANCHOR. When the newest run's headSha is not the commit being
 * released, the question is not "is there a green run somewhere on this branch"
 * — `--limit 1` will happily return one for an older commit. It is "has anything
 * CI cares about changed since the commit CI actually verified". So the diff is
 * anchored at that run's headSha and the tip is integration HEAD. Anchoring at
 * origin/<production> or at the previous release tag both blow up: the range
 * then spans real code on every release and the gate blocks everything —
 * including the resume path, whose HEAD is the [skip ci] bump commit.
 *
 * @param {(cmd: string, args: string[], opts: object) => object} spawn injectable for testing.
 * @param {(root: string, args: string[]) => string} gitRevParse injectable for testing.
 */
export function evaluateCiGate({ projectRoot, integration, spawn = spawnSync, revParse = null, ciWorkflow = undefined }) {
  // backlog.feat.release-skip-stale-ci (step 0): the CI workflow name comes from the project's
  // .rks/project.json `ciWorkflow` (default "CI"). A present-but-malformed value refuses BEFORE any
  // gh query — fail closed, and it passes through enforcementOverride like any gate refusal.
  const workflow = resolveCiWorkflow(ciWorkflow);
  if (!workflow.ok) return { ok: false, error: workflow.error };
  const ciWorkflowName = workflow.name;

  // NOT APPLICABLE is not the same as NO VERDICT. A project with no GitHub
  // remote has no CI to consult — requiring a verdict there would block every
  // release in every non-GitHub project, which is the same unusable-gate
  // failure as blocking on a notes-only tail. This is narrow and verifiable:
  // the remote either points at a GitHub host or it does not. A repo that DOES
  // have one still owes a verdict.
  const remotes = spawn("git", ["remote", "-v"], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
  if (!remotes || remotes.status !== 0) {
    // Could not determine APPLICABILITY. Treating this as "not applicable"
    // would be the original defect wearing a different hat — an unobtainable
    // answer read as permission.
    return {
      ok: false,
      error: `Could not determine whether ${integration} has a GitHub remote (git remote -v failed). Refusing to release without establishing whether CI applies.`,
    };
  }
  if (!isGitHubRemoteUrl(remotes.stdout || "")) {
    return { ok: true, skipped: "no_github_remote" };
  }

  // backlog.feat.release-skip-stale-ci — THE CI WORKFLOW'S VERDICT FOR THE RELEASE COMMIT.
  //
  // This used to take the newest run of ANY workflow on the branch, then diff that run's sha
  // to HEAD. On 2026-09-29 it named 4b6ce4d5 and e82a8f52 as "last verified" while CI had just
  // passed on the real code tip — twice blocking a release. Now:
  //   1. candidates = HEAD, then first-parent ancestors that differ from HEAD ONLY on CI-ignored
  //      paths (bounded walk);
  //   2. per candidate (newest first), list runs of the CI workflow for exactly that commit (the
  //      newest MAX_CI_CANDIDATES candidates) or read them from one branch-wide query of the CI
  //      workflow's newest runs (older candidates), and discard any run whose workflowName or
  //      headSha does not match;
  //   3. the FIRST candidate with a CI run decides with its newest run: in progress → refuse,
  //      failed → refuse (with the run's failure detail), success → pass. No run for any
  //      candidate → refuse.
  // Every verdict names the run it came from, so the next surprise is self-diagnosing.
  let headSha = "";
  try {
    const resolved = revParse
      ? revParse(projectRoot, ["rev-parse", integration])
      : runGit(projectRoot, ["rev-parse", integration]);
    headSha = String(resolved || "").trim();
  } catch (e) {
    return {
      ok: false,
      error: `CI status could not be determined for ${integration}: resolving the release commit failed (${e?.message}). Refusing to release without a verdict.`,
    };
  }
  if (!headSha) {
    return {
      ok: false,
      error: `Could not resolve the release commit for ${integration} (integration HEAD unresolved). Refusing to release without a verdict.`,
    };
  }

  // 1. Candidate walk.
  const ancestry = spawn(
    "git",
    ["rev-list", "--first-parent", `--max-count=${MAX_CI_WALK + 1}`, headSha],
    { cwd: projectRoot, encoding: "utf8", timeout: 30_000 },
  );
  if (!ancestry || ancestry.status !== 0) {
    return {
      ok: false,
      error: `Could not list the ancestry of ${integration} (${headSha.slice(0, 8)}) to find CI-equivalent commits (git rev-list failed). Refusing to release without a verdict.`,
    };
  }
  const ancestors = (ancestry.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);

  // backlog.fix.release-resume-ci-gate-lockstep-bump-deadlock — THE BUMP-COMMIT EXEMPTION.
  // On a resume, HEAD is the `chore(release): X.Y.Z` bump commit, which carries [skip ci], so no
  // run can exist for it. Exempt it when its diff against its first parent P touches only
  // RELEASE_BUMP_COMMIT_FILES or CI-ignored paths (runRelease stages the released story notes into
  // the bump commit), and anchor the walk at P. Every read that cannot be completed denies the
  // exemption (fail closed); a denial is reported (bumpCommitExemptDenied, the no-run error text,
  // and an [rks_release] log line), except for a HEAD whose subject was read and is not a bump.
  let bumpParent = null;
  let bumpCommitFiles = null;
  let bumpDenied = null;
  const subjectRead = spawn("git", ["log", "-1", "--format=%s", headSha], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
  if (!subjectRead || subjectRead.status !== 0) {
    bumpDenied = { reason: "subject_read_failed" };
  } else if (isReleaseBumpSubject(String(subjectRead.stdout || "").trim())) {
    const parent = ancestors[1];
    if (!parent) {
      bumpDenied = { reason: "no_first_parent" };
    } else {
      const bumpDiff = spawn("git", ["diff", "--name-only", `${parent}..${headSha}`], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
      if (!bumpDiff || bumpDiff.status !== 0) {
        bumpDenied = { reason: "diff_read_failed" };
      } else {
        const files = (bumpDiff.stdout || "").split("\n").map((f) => f.trim()).filter(Boolean);
        const outside = files.filter((f) => !RELEASE_BUMP_COMMIT_FILES.includes(f) && !isCiIgnored(f));
        if (files.length === 0) {
          bumpDenied = { reason: "empty_diff" };
        } else if (outside.length > 0) {
          bumpDenied = { reason: "files_outside_set", files: outside };
        } else {
          bumpParent = parent;
          bumpCommitFiles = files;
        }
      }
    }
  }
  const bumpDeniedText = bumpDenied
    ? `Bump-commit exemption denied: ${bumpDenied.reason}${bumpDenied.files ? ` (${bumpDenied.files.join(", ")})` : ""}`
    : "";
  if (bumpDenied) {
    console.error(`[rks_release] ${bumpDeniedText} — HEAD ${headSha.slice(0, 8)} of ${integration} must carry its own CI verdict.`);
  }
  // Every return reached after the decision carries its outcome; a non-bump HEAD is untouched.
  const withBump = (result) => {
    if (bumpParent) return { ...result, bumpCommitExempt: true, bumpCommitFiles };
    if (bumpDenied) return { ...result, bumpCommitExemptDenied: bumpDenied };
    return result;
  };

  const candidates = [headSha];
  // Exempt: P is the second candidate, and ancestors beyond P are compared against P, never HEAD.
  const walkTip = bumpParent || headSha;
  if (bumpParent) candidates.push(bumpParent);
  let walkClosed = false;
  let walkTruncated = false;
  for (const sha of ancestors) {
    if (sha === headSha || sha === walkTip) continue;
    const diff = spawn("git", ["diff", "--name-only", `${sha}..${walkTip}`], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
    if (!diff || diff.status !== 0) {
      return withBump({
        ok: false,
        error: `Could not read the diff from ${sha.slice(0, 8)} to ${bumpParent ? `the bump commit's parent ${walkTip.slice(0, 8)} on ${integration}` : `${integration} HEAD ${headSha.slice(0, 8)}`} while walking CI-equivalent ancestors. Refusing to release without a verdict.`,
      });
    }
    const changed = (diff.stdout || "").split("\n").map((f) => f.trim()).filter(Boolean);
    if (changed.some((f) => !isCiIgnored(f))) { walkClosed = true; break; }
    // The bound limits how far back the search goes; it never pre-empts a verdict. Candidates
    // inside it are still queried newest-first, so HEAD's own run decides a long tail.
    // backlog.fix.release-ci-gate-bound-refuses-before-head-verdict
    // backlog.fix.release-ci-gate-long-notes-tail — the walk bound is MAX_CI_WALK, separate from
    // the per-commit query bound MAX_CI_CANDIDATES.
    if (candidates.length >= MAX_CI_WALK) { walkTruncated = true; break; }
    candidates.push(sha);
  }
  if (!walkClosed && ancestors.length > MAX_CI_WALK) walkTruncated = true;

  // 2 + 3. Query per candidate, newest candidate first. The FIRST candidate with a bound run
  // decides with its newest run; both lookups below hand that candidate to decide().
  const decide = (candidate, bound) => {
    // gh run list does not reliably return the newest run first — order explicitly, and never
    // step over a newer running/failed run to reach an older green one.
    let latest;
    if (bound.length === 1) {
      latest = bound[0];
    } else if (bound.some((r) => typeof r.createdAt !== "string" || !r.createdAt)) {
      return withBump({
        ok: false,
        error: `Could not order the CI runs for ${integration} at ${candidate.slice(0, 8)} (a run carried no createdAt). Refusing to release without a verdict.`,
      });
    } else {
      latest = bound.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
    }
    const verdict = describeCiVerdict(latest, candidate, candidates.length);
    const runUrl = latest.url || `https://github.com (run ${latest.databaseId})`;
    if (latest.status !== "completed") {
      return withBump({ ok: false, error: `CI in progress at ${runUrl} — ${verdict.text}`, ...verdict.fields });
    }
    if (latest.conclusion !== "success") {
      const diagnostics = fetchCiDiagnostics({ projectRoot, runId: latest.databaseId, runUrl });
      return withBump({
        ok: false,
        error: `CI failed on ${integration} (conclusion: ${latest.conclusion}) — ${verdict.text}. Fix before releasing.`,
        diagnostics,
        ...verdict.fields,
      });
    }
    return withBump({ ok: true, headSha, runSha: candidate, ...verdict.fields });
  };

  // The newest MAX_CI_CANDIDATES candidates: one gh run list per commit, newest first.
  for (const candidate of candidates.slice(0, MAX_CI_CANDIDATES)) {
    const ciCheck = spawn(
      "gh",
      ["run", "list", "--workflow", ciWorkflowName, "--branch", integration, "--commit", candidate, "--limit", "20", "--json", "databaseId,url,status,conclusion,headSha,createdAt,workflowName,event"],
      { cwd: projectRoot, encoding: "utf8", timeout: 30_000 },
    );
    // status === null is a timeout or signal kill; anything non-zero is a failed
    // query. Neither is evidence that CI passed.
    if (!ciCheck || ciCheck.status !== 0) {
      const detail = (ciCheck && (ciCheck.stderr || "").trim()) || (ciCheck && ciCheck.status === null ? "timed out" : "non-zero exit");
      return withBump({
        ok: false,
        error: `Could not determine CI status for ${integration} (gh run list failed: ${detail}). Refusing to release without a verdict — re-run once gh is reachable, or override deliberately.`,
      });
    }
    let runs;
    try {
      runs = JSON.parse(ciCheck.stdout);
    } catch (e) {
      return withBump({
        ok: false,
        error: `Could not parse CI status for ${integration} (gh run list returned unreadable output: ${e?.message}). Refusing to release without a verdict.`,
      });
    }
    // Client-side binding: a flag the CLI ignores must not leak another workflow's or another
    // commit's verdict.
    const bound = (Array.isArray(runs) ? runs : []).filter(
      (r) => r && r.workflowName === ciWorkflowName && String(r.headSha || "").trim() === candidate,
    );
    if (bound.length === 0) continue;
    return decide(candidate, bound);
  }

  // backlog.fix.release-ci-gate-long-notes-tail — THE OLDER CANDIDATES OF A LONG TAIL.
  // Story-note commits routinely put more than MAX_CI_CANDIDATES CI-ignored-only commits on top of
  // the last CI-relevant commit, which usually holds the only CI run. The older candidates are read
  // from ONE query of the CI workflow's newest MAX_CI_RUNS runs on the integration branch, bound
  // client-side (workflowName and headSha) to exactly those candidates and visited newest candidate
  // first, so no older green run is reached over a newer candidate's run.
  const deepCandidates = candidates.slice(MAX_CI_CANDIDATES);
  if (deepCandidates.length > 0) {
    const deepArgs = ["run", "list", "--workflow", ciWorkflowName, "--branch", integration, "--limit", String(MAX_CI_RUNS), "--json", "databaseId,url,status,conclusion,headSha,createdAt,workflowName,event"];
    const deepCheck = spawn("gh", deepArgs, { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
    if (!deepCheck || deepCheck.status !== 0) {
      const detail = (deepCheck && (deepCheck.stderr || "").trim()) || (deepCheck && deepCheck.status === null ? "timed out" : "non-zero exit");
      return withBump({
        ok: false,
        error: `Could not determine CI status for the ${deepCandidates.length} older CI-ignored-only commits of ${integration} (branch-wide gh run list failed: ${detail}). Refusing to release without a verdict.`,
      });
    }
    let deepRuns;
    try {
      deepRuns = JSON.parse(deepCheck.stdout);
    } catch (e) {
      return withBump({
        ok: false,
        error: `Could not parse the branch-wide CI runs of ${integration} (gh run list returned unreadable output: ${e?.message}). Refusing to release without a verdict.`,
      });
    }
    if (!Array.isArray(deepRuns)) {
      return withBump({
        ok: false,
        error: `Could not read the branch-wide CI runs of ${integration} (gh run list did not return a list). Refusing to release without a verdict.`,
      });
    }
    const workflowRuns = deepRuns.filter((r) => r && r.workflowName === ciWorkflowName);
    const refuse = (error) => withBump({ ok: false, error, run: null, candidate: null, candidateCount: candidates.length });
    // A run this page binds to one of the newest candidates appeared after that commit was queried
    // alone and returned none. Reaching an older candidate over it would step over a newer run.
    for (const near of candidates.slice(0, MAX_CI_CANDIDATES)) {
      if (workflowRuns.some((r) => String(r.headSha || "").trim() === near)) {
        return refuse(`A ${ciWorkflowName}-workflow run of ${integration} bound to ${near.slice(0, 8)} appeared in the branch-wide query after that commit was queried alone and returned none, so its newest run cannot be chosen. Refusing to release without a verdict.`);
      }
    }
    // PAGE DEPTH IS OBSERVED, NEVER INFERRED. A page shorter than MAX_CI_RUNS holds every run of
    // the workflow on the branch. A full page may hide older runs, and every hidden run was created
    // before the page's oldest run. A run of a commit cannot be created before that commit exists,
    // so a hidden run of a newer candidate X is ruled out only when the page's oldest run was created
    // more than CI_CLOCK_SKEW_MS before X's committer time. Which shas the page's runs carry proves
    // nothing about how far back the page reaches.
    const pageFull = deepRuns.length >= MAX_CI_RUNS;
    for (let i = 0; i < deepCandidates.length; i++) {
      const candidate = deepCandidates[i];
      const bound = workflowRuns.filter((r) => String(r.headSha || "").trim() === candidate);
      if (bound.length === 0) continue;
      const newer = deepCandidates.slice(0, i);
      if (pageFull && newer.length > 0) {
        const pageTimes = deepRuns.map((r) => (r && typeof r.createdAt === "string" ? Date.parse(r.createdAt) : NaN));
        if (pageTimes.some((t) => !Number.isFinite(t))) {
          return refuse(`Could not tell how far back the ${deepRuns.length} branch-wide CI runs of ${integration} reach (a run carried no readable createdAt). Refusing to release without a verdict.`);
        }
        const pageOldest = Math.min(...pageTimes);
        const timesRead = spawn("git", ["log", "--no-walk=unsorted", "--format=%H %ct", ...newer], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
        if (!timesRead || timesRead.status !== 0) {
          const detail = (timesRead && (timesRead.stderr || "").trim()) || (timesRead && timesRead.status === null ? "timed out" : "non-zero exit");
          return refuse(`Could not read the committer times of the ${newer.length} newer CI-ignored-only commits of ${integration} (git log failed: ${detail}). Refusing to release without a verdict.`);
        }
        const committedMs = new Map();
        for (const line of String(timesRead.stdout || "").split("\n")) {
          const m = /^(\S+) (\d+)$/.exec(line.trim());
          if (m) committedMs.set(m[1], Number(m[2]) * 1000);
        }
        for (const x of newer) {
          if (!committedMs.has(x)) {
            return refuse(`Could not read the committer time of ${x.slice(0, 8)} on ${integration} (git log returned no readable time for it). Refusing to release without a verdict.`);
          }
          if (!(pageOldest < committedMs.get(x) - CI_CLOCK_SKEW_MS)) {
            return refuse(`A ${ciWorkflowName}-workflow run of ${integration} is bound to the older CI-ignored-only commit ${candidate.slice(0, 8)}, but the oldest of the ${deepRuns.length} newest runs read was not created more than ${CI_CLOCK_SKEW_MS / 60_000} minutes before the newer commit ${x.slice(0, 8)} was committed, so an older run of a newer candidate cannot be ruled out. Refusing to release without a verdict.`);
          }
        }
      }
      return decide(candidate, bound);
    }
  }

  // 4. No run for any candidate.
  const oldest = candidates[candidates.length - 1];
  if (walkTruncated) {
    return withBump({
      ok: false,
      error: `No ${ciWorkflowName}-workflow run for ${headSha.slice(0, 8)} or any of the ${candidates.length} CI-ignored-only commits back to ${oldest.slice(0, 8)}: no CI-workflow run was found within the bounded walk (more than ${MAX_CI_WALK} CI-ignored-only commits sit on top of the last CI-relevant commit of ${integration}). Refusing to release without a verdict.${bumpDenied ? ` ${bumpDeniedText}` : ""}`,
      run: null,
      candidate: null,
      candidateCount: candidates.length,
    });
  }
  return withBump({
    ok: false,
    error: `No ${ciWorkflowName}-workflow run for ${headSha.slice(0, 8)} or any CI-ignored-only ancestor back to ${oldest.slice(0, 8)} (${candidates.length} candidate(s)). No CI-workflow run was found — push and let CI run before releasing. Refusing to release without a verdict.${bumpDenied ? ` ${bumpDeniedText}` : ""}`,
    run: null,
    candidate: null,
    candidateCount: candidates.length,
  });
}

/**
 * Map a `publish()` result onto the local `publishResult` shape Step 7 records and Step 7b
 * gates on. Extracted as a PURE, EXPORTED function on purpose: `publishResult` is a local
 * variable inside `runRelease`, so a test that only drives `publish()` proves link 1 of a
 * two-link chain. This is link 2, and it is directly assertable with no mocking at all.
 *
 * The Step 7b gate is literally `if (publishResult?.ok)`. Therefore:
 *   - a SUPPRESSED publish MUST map to an object whose `.ok` is NOT truthy. The shape
 *     `{ ok: true, suppressed: true }` is FORBIDDEN — it would fire
 *     `gh release create v<version> --repo <public mirror> --target <branch>` in the exact
 *     scenario suppression exists to prevent.
 *   - suppression is kept OFF the `Publish to <remote> failed` string, so a disarmed remote
 *     and a genuine publish failure stay discriminable.
 */
export function mapPublishOutcome(pubResult, remoteName = pubResult?.remote || "remote") {
  if (pubResult?.suppressed) {
    return {
      ok: false,
      suppressed: true,
      skipped: true,
      reason:
        pubResult.reason ||
        `publish to ${remoteName} is disarmed in .routekit/publish-profiles.yaml`,
    };
  }
  if (!pubResult?.ok) {
    return { ok: false, warning: `Publish to ${remoteName} failed: ${pubResult?.error}` };
  }
  return { ok: true };
}

// backlog.fix.release-unbounded-network-subprocess-hang: runRelease bounds every network git/gh spawn
// it issues directly (push, fetch, ls-remote, gh). A killed spawn is decided from the observed result
// (status null + signal, or error.code ETIMEDOUT — same test as runStagingMerge and gh-tools'
// isSpawnTimeout), never from the step being attempted. Before production is on origin a timeout is a
// named failure (timeout_at) with the guarded rollback; after it, a timeout is reported, never rolled back.
// publish.mjs's own network calls and the move to async spawn are follow-ups (ARCH decision).
const RELEASE_GIT_NETWORK_TIMEOUT_MS = 120_000;
const RELEASE_GH_TIMEOUT_MS = 60_000;
const releaseSpawnTimedOut = stagingMergeSpawnTimedOut;

/**
 * backlog.feat.release-write-release-notes: the body of the `## [<version>] - ` entry in
 * CHANGELOG.md under `projectRoot` — the heading line excluded, up to the next `## [` heading
 * or the end of the file, trimmed. Returns null when the file or the entry is absent, or when
 * the entry body is empty (an empty body is not release notes). A resumed release reads its
 * notes from here: the committed entry, never a re-derived string.
 */
export function extractChangelogEntry(projectRoot, version) {
  const changelogPath = path.join(projectRoot, "CHANGELOG.md");
  if (!fs.existsSync(changelogPath)) return null;
  const lines = fs.readFileSync(changelogPath, "utf8").split("\n");
  const heading = `## [${version}] - `;
  const start = lines.findIndex((line) => line.startsWith(heading));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## [")) { end = i; break; }
  }
  const body = lines.slice(start + 1, end).join("\n").trim();
  return body === "" ? null : body;
}

/** True only for `{ enabled: true, reason: <non-empty trimmed string> }` — the enforcementOverride shape. */
function isValidNotesOverride(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
    value.enabled === true && typeof value.reason === "string" && value.reason.trim() !== "";
}

export async function runRelease({ projectRoot, version = "patch", changelog = null, projectId = "unknown", projectRecord = null, projectJson = null, enforcementOverride = null, notesOverride = null, notesCoverage = null, notesExclusions = null, dryRun = false }) {
  const timestamp = new Date().toISOString();
  const releaseStartMs = Date.now();
  const collector = ensureTelemetryStorage(projectRoot);
  // Named failure for a network spawn killed at its timeout. `note` states what is (and is not) known
  // about local and origin state after the kill.
  const releaseTimeoutFailure = (step, label, timeoutMs, note = "", extra = {}) => {
    const error = `${label} timed out after ${timeoutMs}ms (step: ${step}).${note ? ` ${note}` : ""}`;
    try { collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason: "network_timeout", timeout_at: step }); } catch (e) { /* telemetry is best-effort */ }
    return { ok: false, error, timeout_at: step, timeoutMs, ...extra };
  };
  try {
    // Resolve branch topology — integration (release source) + production (release
    // target). Defaults to staging/main; 3-branch projects override via getBranchConfig.
    const branchConfig = getBranchConfig(projectRecord, projectJson);
    const currentBranch = runGit(projectRoot, ["branch", "--show-current"]);
    // A dry run is not a release: it records no release lifecycle event but its own dry-run one.
    if (!dryRun) collector.emit("release.start", projectId, { version, bump: version, branch: currentBranch });
    if (currentBranch !== branchConfig.integration) {
      if (!dryRun) collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error: `Must be on ${branchConfig.integration} branch to release` });
      return { ok: false, error: `Must be on ${branchConfig.integration} branch to release` };
    }
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
    if (status.stdout.trim()) {
      // NAME the state a previous release left behind, rather than reporting it as ordinary
      // uncommitted work. Refuses either way — this never commits anything.
      const stranded = classifyDirtyTree(status.stdout, (file) =>
        (spawnSync("git", ["diff", "HEAD", "--unified=0", "--", file], { cwd: projectRoot, encoding: "utf8" }).stdout || ""),
      );
      if (stranded) {
        const error =
          `${stranded.notes.length} story note(s) carry an uncommitted release transition left by a ` +
          `previous rks_release run. Commit them on ${branchConfig.integration} (they are the ` +
          `phase: released + releasedIn changes), then retry rks_release.`;
        if (!dryRun) collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason: "stranded_release_transitions" });
        return { ok: false, reason: "stranded_release_transitions", error, strandedNotes: stranded.notes };
      }
      // backlog.fix.release-archives-live-integrated-notes: a half-finished archive is named, never
      // committed — it carries id and status rewrites beyond a transition, so it needs review.
      const interrupted = classifyInterruptedArchive(status.stdout, (file) =>
        (spawnSync("git", ["diff", "HEAD", "--unified=0", "--", file], { cwd: projectRoot, encoding: "utf8" }).stdout || ""),
      );
      if (interrupted) {
        const named = interrupted.pairs.map((p) => `${p.live} -> ${p.archived}`).join(", ");
        const error =
          `${interrupted.pairs.length} story note(s) carry an uncommitted archive left by a previous rks_release ` +
          `run: ${named} (the live path is deleted and the backlog.z_implemented path holds the released note, ` +
          `with its id and status rewritten). Review and commit them on ${branchConfig.integration}, then retry rks_release.`;
        if (!dryRun) collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason: "interrupted_release_archive" });
        return { ok: false, reason: "interrupted_release_archive", error, strandedNotes: interrupted.notes };
      }
      return { ok: false, error: "Working tree not clean" };
    }

    // RELEASE NOTES (backlog.feat.release-write-release-notes). One LOCAL block, before the
    // first network call (the pre-bump fetch below), so before the integration self-push and
    // the CI gate: a refusal here leaves every file, ref and remote untouched. There is no
    // git-log fallback — commit subjects never become release notes.
    // Commits the self-push below sent to origin/<integration>; set only once that push was
    // observed to exit 0, so it is 0 exactly when no push was made.
    let integrationSelfPushedCommits = 0;
    if (notesOverride !== null && notesOverride !== undefined && !isValidNotesOverride(notesOverride)) {
      const error = "notesOverride is invalid: it must be { enabled: true, reason: '<non-empty reason>' }. Nothing was changed.";
      try { if (!dryRun) collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason: "notes_override_invalid" }); } catch (e) { /* telemetry is best-effort */ }
      return { ok: false, reason: "notes_override_invalid", error };
    }
    // NOTES ACCOUNTING (backlog.feat.release-notes-account-for-released-stories). Shape first, on
    // fresh and resumed runs alike; still local, still before the first network call.
    const coverageShapeRefusal = validateNotesCoverageInputs(notesCoverage, notesExclusions);
    if (coverageShapeRefusal) {
      const { reason, error } = coverageShapeRefusal;
      try { if (!dryRun) collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason }); } catch (e) { /* telemetry is best-effort */ }
      return { ok: false, reason, error };
    }
    const hasCoverageInput = isPlainObject(notesCoverage) && Object.keys(notesCoverage).length > 0;
    const hasExclusionsInput = Array.isArray(notesExclusions) && notesExclusions.length > 0;
    const ignoredCoverageInputs = [hasCoverageInput ? "notesCoverage" : null, hasExclusionsInput ? "notesExclusions" : null].filter(Boolean);
    const changelogText = typeof changelog === "string" ? changelog.trim() : "";
    // Fresh vs resume decided locally, the same way the resume detection below decides it.
    const notesResumeVersion = isReleaseBumpSubject(runGit(projectRoot, ["log", "-1", "--format=%s", branchConfig.integration]));
    let notes = null;
    let notesOverrideApplied = false;
    let resumeEntryBody = null;
    let ignoredChangelogWarning = null;
    // Set only when an input was passed but did not apply (waiver or resume); appended to the
    // warning chain of whichever return the run reaches, never assigned over it.
    let ignoredCoverageWarning = null;
    // Fresh run only: the candidate set the notes were accounted against, the dry-run report,
    // and the accounting recorded on success (non-empty only).
    let releaseCandidates = null;
    let coverageReport = null;
    let appliedNotesCoverage = null;
    let appliedNotesExclusions = null;
    let releaseNotesTerms = [];
    if (!notesResumeVersion) {
      // LEAK GATE (backlog.feat.release-notes-brief-and-leak-gate): the published text must carry
      // no story id and no denylisted term. The denylist is loaded first and fails closed; a dry
      // run refuses an invalid denylist too, but emits no release telemetry.
      const denylist = loadReleaseNotesDenylist(projectRoot, projectJson);
      if (!denylist.ok) {
        const { reason, error, denylistSource, denylistProblem } = denylist;
        try { if (!dryRun) collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason, denylistSource, denylistProblem }); } catch (e) { /* telemetry is best-effort */ }
        return denylist;
      }
      releaseNotesTerms = denylist.terms;
      releaseCandidates = listReleaseCandidates(projectRoot);
      if (changelogText) {
        notes = changelogText;
        const ev = evaluateNotesCoverage(releaseCandidates, notes, notesCoverage, notesExclusions);
        const storyIdLeaks = findStoryIds(notes);
        const deniedTerms = findDeniedTerms(notes, releaseNotesTerms);
        coverageReport = {
          unknownStories: [...ev.unknownCoverage, ...ev.unknownExclusions],
          unaccountedStories: ev.unaccountedStories,
          phrasesNotFound: ev.phrasesNotFound,
          excludedStories: ev.excludedStories,
          storyIdLeaks,
          deniedTerms,
        };
        if (!dryRun) {
          // The leak gate is checked first: a text that must not be published is refused whatever
          // its coverage.
          let refusal = leakRefusal(storyIdLeaks, deniedTerms, "changelog");
          if (refusal) {
            // refused by the leak gate
          } else if (ev.unknownCoverage.length > 0) {
            refusal = {
              ok: false, reason: "notes_coverage_invalid", unknownStories: ev.unknownCoverage,
              error: `notesCoverage names ${ev.unknownCoverage.length} story id(s) this release does not transition (not a phase: integrated backlog note): ${ev.unknownCoverage.join(", ")}. Remove them, or call rks_release with dryRun: true to list the stories. Nothing was changed.`,
            };
          } else if (ev.unknownExclusions.length > 0) {
            refusal = {
              ok: false, reason: "notes_exclusions_invalid", unknownStories: ev.unknownExclusions,
              error: `notesExclusions names ${ev.unknownExclusions.length} story id(s) this release does not transition (not a phase: integrated backlog note): ${ev.unknownExclusions.join(", ")}. Remove them, or call rks_release with dryRun: true to list the stories. Nothing was changed.`,
            };
          } else if (ev.unaccountedStories.length > 0) {
            refusal = {
              ok: false, reason: "release_notes_incomplete", unaccountedStories: ev.unaccountedStories, phrasesNotFound: ev.phrasesNotFound,
              error:
                `The release notes do not account for ${ev.unaccountedStories.length} of the ${releaseCandidates.length} stories this release transitions ` +
                `(${ev.phrasesNotFound.length} mapped phrase(s) not found in changelog): ${ev.unaccountedStories.join(", ")}. ` +
                "Map each story in notesCoverage to a phrase that occurs in changelog (exact, case-sensitive), or exclude it with a reason " +
                "in notesExclusions. Call rks_release with dryRun: true for a drafted text, a coverage mapping and a coverage report. Nothing was changed.",
            };
          }
          if (refusal) {
            try { collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error: refusal.error, reason: refusal.reason, ...(refusal.deniedTerms ? { deniedTerms: refusal.deniedTerms } : {}) }); } catch (e) { /* telemetry is best-effort */ }
            return refusal;
          }
          if (hasCoverageInput) {
            appliedNotesCoverage = Object.fromEntries(Object.entries(notesCoverage).map(([id, phrase]) => [id, phrase.trim()]));
          }
          if (hasExclusionsInput) appliedNotesExclusions = ev.excludedStories;
        }
      } else if (notesOverride !== null && notesOverride !== undefined) {
        notes = `Release notes waived: ${notesOverride.reason.trim()}`;
        const waiverRefusal = dryRun ? null : leakRefusal(findStoryIds(notes), findDeniedTerms(notes, releaseNotesTerms), "notesOverride reason");
        if (waiverRefusal) {
          try { collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error: waiverRefusal.error, reason: waiverRefusal.reason, ...(waiverRefusal.deniedTerms ? { deniedTerms: waiverRefusal.deniedTerms } : {}) }); } catch (e) { /* telemetry is best-effort */ }
          return waiverRefusal;
        }
        notesOverrideApplied = true;
        if (ignoredCoverageInputs.length > 0) {
          ignoredCoverageWarning =
            `Release notes waived by notesOverride: the ${ignoredCoverageInputs.join(" and ")} argument(s) were ignored. ` +
            "Coverage is checked only against a written changelog.";
        }
      } else if (!dryRun) {
        const error =
          "Release notes are required: pass changelog (user-facing notes written from the released stories, " +
          "never from commit subjects), or pass notesOverride: { enabled: true, reason } on the user's explicit " +
          "direction. Nothing was changed.";
        try { collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason: "release_notes_missing" }); } catch (e) { /* telemetry is best-effort */ }
        return { ok: false, reason: "release_notes_missing", error };
      }
    } else {
      // The tree is clean (checked above), so the file on disk is the HEAD copy.
      resumeEntryBody = extractChangelogEntry(projectRoot, notesResumeVersion);
      if (changelogText) {
        ignoredChangelogWarning =
          `Resumed release ${notesResumeVersion}: the changelog argument was ignored. A resumed release uses the ` +
          `CHANGELOG.md entry committed in its chore(release): ${notesResumeVersion} bump commit.`;
      }
      if (ignoredCoverageInputs.length > 0) {
        ignoredCoverageWarning =
          `Resumed release ${notesResumeVersion}: the ${ignoredCoverageInputs.join(" and ")} argument(s) were ignored. A resumed ` +
          `release publishes the CHANGELOG.md entry committed in its chore(release): ${notesResumeVersion} bump commit and runs no coverage check.`;
      }
    }

    // DRY RUN — returns here, before the pre-bump fetch: no fetch, push, commit, tag, checkout,
    // merge or gh call, no file written, no story transitioned. Coverage findings are reported,
    // not refused; a later real call re-runs every check.
    if (dryRun) {
      let dryVersion = notesResumeVersion;
      if (!dryVersion) {
        const dryPkgPath = path.join(projectRoot, "package.json");
        if (!fs.existsSync(dryPkgPath)) return { ok: false, error: "No package.json found" };
        const [dMajor, dMinor, dPatch] = JSON.parse(fs.readFileSync(dryPkgPath, "utf8")).version.split(".").map(Number);
        if (version === "major") dryVersion = `${dMajor + 1}.0.0`;
        else if (version === "minor") dryVersion = `${dMajor}.${dMinor + 1}.0`;
        else dryVersion = `${dMajor}.${dMinor}.${dPatch + 1}`;
      }
      const stories = releaseCandidates || listReleaseCandidates(projectRoot);
      // What the release WOULD archive, and which live candidates an existing twin blocks.
      // Read-only: no helper is called and nothing is written.
      const dryArchives = predictReleaseArchives(projectRoot, stories);
      const draft = draftReleaseNotes(stories, releaseNotesTerms);
      const notesBrief = buildReleaseNotesBrief(stories, releaseNotesTerms);
      try { collector.emit("release.dry_run", projectId, { version: dryVersion, bump: version, branch: currentBranch, stories: stories.length, durationMs: Date.now() - releaseStartMs }); } catch (e) { /* telemetry is best-effort */ }
      return {
        ok: true,
        dryRun: true,
        published: false,
        version: dryVersion,
        resumed: Boolean(notesResumeVersion),
        stories,
        archived: dryArchives.archived,
        archiveConflicts: dryArchives.archiveConflicts,
        archiveFailures: dryArchives.archiveFailures,
        notesBrief,
        notesDraft: draft.text,
        coverageDraft: draft.coverage,
        coverage: coverageReport,
        committedEntry: notesResumeVersion ? resumeEntryBody : null,
      };
    }

    const preBumpFetch = spawnSync("git", ["fetch", "origin", branchConfig.integration], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
    if (releaseSpawnTimedOut(preBumpFetch)) {
      return releaseTimeoutFailure("fetch_integration", `git fetch origin ${branchConfig.integration}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, "Nothing was changed; re-run rks_release.");
    }
    const syncCountResult = spawnSync("git", ["rev-list", "--left-right", "--count", `${branchConfig.integration}...origin/${branchConfig.integration}`], { cwd: projectRoot, encoding: "utf8" });
    if (syncCountResult.status !== 0) {
      return { ok: false, error: `Failed to compare ${branchConfig.integration} with origin/${branchConfig.integration}.` };
    }
    const [syncAhead, syncBehind] = syncCountResult.stdout.trim().split(/\s+/).map(Number);
    if (syncAhead > 0 && syncBehind === 0) {
      // Clean fast-forward ahead: origin/<integration> is an ancestor of local HEAD, so a plain
      // push is a guaranteed remote fast-forward (no --force, no rewrite). Self-push here — the
      // governed release path previously dead-ended asking the user to `git push` manually, even
      // though the off-rail auto-ship already pushes staging via this same mechanism
      // (guardrails-audit.mjs). On push failure ABORT before any irreversible step (version bump,
      // production ff-merge, tag) — never force-push, never proceed.
      const pushAhead = spawnSync("git", ["push", "origin", branchConfig.integration], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
      if (releaseSpawnTimedOut(pushAhead)) {
        return releaseTimeoutFailure("push_integration_ahead", `git push origin ${branchConfig.integration}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, `No version bump was made; whether ${branchConfig.integration} reached origin is unknown. Re-run rks_release.`);
      }
      if (pushAhead.status !== 0) {
        const detail = (pushAhead.stderr || pushAhead.stdout || "").trim();
        collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error: `Failed to push ${branchConfig.integration} to origin` });
        return { ok: false, error: `Failed to push ${branchConfig.integration} to origin/${branchConfig.integration}${detail ? `: ${detail}` : "."} Resolve and re-run release.` };
      }
      // Observed: the push exited 0, so these commits are now on origin/<integration>.
      integrationSelfPushedCommits = syncAhead;
    }
    if (syncBehind > 0 && syncAhead === 0) {
      return { ok: false, error: `Local ${branchConfig.integration} is behind origin/${branchConfig.integration}. Pull first.` };
    }
    if (syncAhead > 0 && syncBehind > 0) {
      return { ok: false, error: `${branchConfig.integration} has diverged from origin/${branchConfig.integration}. Rebase or reset.` };
    }

    // CI GATE — FAILS CLOSED.
    //
    // This block used to be wrapped in `if (ciCheck.status === 0)` with no
    // `else`, and its parse in a `catch { /* proceed */ }`. Every way of NOT
    // obtaining a verdict — non-zero exit, timeout, unparseable JSON, zero runs
    // — fell straight through to the version bump and the ff-merge. That is not
    // hypothetical: on 2026-08-17 the local `gh` returned HTTP 404, the gate was
    // skipped wholesale, and v0.39.0 was cut onto `main` while staging CI was
    // red. A gate that cannot reach a verdict must block, not shrug.
    const ciGate = evaluateCiGate({ projectRoot, integration: branchConfig.integration, ciWorkflow: projectJson?.ciWorkflow });

    // ONE standalone conjunction, at a single site. Splitting this across
    // branches or folding it into the `if (!ciGate.ok)` below makes the
    // "override must not mark itself applied when the gate is not blocking"
    // case unreachable — the override would silently claim credit on a green
    // release. Mirrors guardrails-audit.mjs's overrideApplied shape.
    const overrideApplied = !ciGate.ok && Boolean(enforcementOverride?.enabled);

    if (!ciGate.ok && !overrideApplied) {
      // This return previously emitted NOTHING. A blocked release reached
      // release.failed only by THROWING into the outer catch — so making the
      // gate return a structured block (which is the point) removed the only
      // path to that telemetry. Emitted here, before the outer catch's own.
      try {
        const collector = ensureTelemetryStorage(projectRoot);
        collector.emit("release.failed", projectId, {
          reason: "ci_gate_blocked",
          error: ciGate.error,
          durationMs: 0,
          branch: branchConfig.integration,
        });
        await collector.flush?.();
      } catch (e) { /* telemetry is best-effort; the block itself is not */ }
      return { ok: false, error: ciGate.error, ...(ciGate.diagnostics ? { diagnostics: ciGate.diagnostics } : {}) };
    }

    if (overrideApplied) {
      console.error(`[rks.release] CI GATE OVERRIDDEN — ${enforcementOverride.reason}`);
    }

    const pkgPath = path.join(projectRoot, "package.json");
    if (!fs.existsSync(pkgPath)) return { ok: false, error: "No package.json found" };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const [major, minor, patch] = pkg.version.split(".").map(Number);
    // Declared out here because the fresh path transitions BEFORE the bump commit and the
    // resume fall-through transitions into its own commit; the success return reads whichever
    // ran. `transitionsInTag` records, on the response, whether the transitions are reachable
    // from the tag — emitted on BOTH paths, because an absent key reads as falsy and would be
    // indistinguishable from the resume value.
    let freshReleasedStories = [];
    // The full transitionIntegratedStories result of this run (archives, conflicts, failures).
    let freshTransition = { releasedStories: [], stagePaths: [], archived: [], archiveConflicts: [], archiveFailures: [] };
    const transitionFailures = {};
    let transitionsInTag = false;
    let transitionCommitWarning = null;
    let lockfileSyncWarning = null;
    let newVersion;
    if (version === "major") newVersion = `${major + 1}.0.0`;
    else if (version === "minor") newVersion = `${major}.${minor + 1}.0`;
    else newVersion = `${major}.${minor}.${patch + 1}`;

    // Resume detection — if the integration branch HEAD is already a `chore(release): X`
    // commit, a prior release run reached the bump but did not finish. Reuse X (never
    // re-derive from package.json, never re-bump) and reconcile against remote state.
    let resuming = false;
    const resumeHeadSubject = runGit(projectRoot, ["log", "-1", "--format=%s", branchConfig.integration]);
    const resumeMatch = isReleaseBumpSubject(resumeHeadSubject);
    if (resumeMatch) {
      resuming = true;
      newVersion = resumeMatch;
      const resumeFetch = spawnSync("git", ["fetch", "origin", branchConfig.production], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
      if (releaseSpawnTimedOut(resumeFetch)) {
        return releaseTimeoutFailure("resume_fetch_production", `git fetch origin ${branchConfig.production}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, "Resume could not read origin state; nothing was changed. Re-run rks_release.", { resumed: true });
      }
      const resumeRemoteMain = runGit(projectRoot, ["rev-parse", `origin/${branchConfig.production}`]);
      const resumeStagingHead = runGit(projectRoot, ["rev-parse", branchConfig.integration]);
      const resumeTagLs = spawnSync("git", ["ls-remote", "--tags", "origin", `v${newVersion}`], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
      // A killed ls-remote says nothing about the tag — never read its empty stdout as "tag absent".
      if (releaseSpawnTimedOut(resumeTagLs)) {
        return releaseTimeoutFailure("resume_ls_remote_tag", `git ls-remote --tags origin v${newVersion}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, `Whether tag v${newVersion} is on origin is unknown; nothing was changed. Re-run rks_release.`, { resumed: true });
      }
      const resumeTagOnOrigin = ((resumeTagLs.stdout || "").trim()) !== "";
      if (resumeRemoteMain === resumeStagingHead && resumeTagOnOrigin) {
        // Resume Row 1 — the release already completed on origin. Fast-forward the local
        // production branch, fetch the tag, finish local story bookkeeping, return.
        spawnSync("git", ["checkout", branchConfig.production], { cwd: projectRoot });
        spawnSync("git", ["merge", "--ff-only", `origin/${branchConfig.production}`], { cwd: projectRoot });
        const resumeTagFetch = spawnSync("git", ["fetch", "origin", "tag", `v${newVersion}`], { cwd: projectRoot, timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
        spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });
        // Resume Row 1 — the release is already on origin, so these transitions land AFTER
        // the tag and are not tag-reachable. They still get committed and pushed here; the
        // run used to return ok:true with the notes dirty in the worktree.
        const resumedTransition = await transitionIntegratedStories(projectRoot, newVersion, projectId);
        let resumedStories = resumedTransition.releasedStories;
        let resumeWarning = null;
        // The release is already complete on origin; a killed local tag fetch is reported, not fatal.
        if (releaseSpawnTimedOut(resumeTagFetch)) {
          resumeWarning = `git fetch origin tag v${newVersion} timed out after ${RELEASE_GIT_NETWORK_TIMEOUT_MS}ms (step: resume_fetch_tag); the tag is on origin but may be missing locally — run: git fetch origin tag v${newVersion}`;
        }
        if (resumedStories.length > 0) {
          const committed = commitTransitions(projectRoot, resumedStories, newVersion, resumedTransition.stagePaths);
          if (committed.ok) {
            const push = spawnSync("git", ["push", "origin", branchConfig.integration], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
            if (releaseSpawnTimedOut(push)) {
              const w = `Story phase transitions were committed but git push origin ${branchConfig.integration} timed out after ${RELEASE_GIT_NETWORK_TIMEOUT_MS}ms (step: resume_push_integration); ${branchConfig.integration} may not be on origin — run: git push origin ${branchConfig.integration}`;
              resumeWarning = resumeWarning ? `${resumeWarning}\n${w}` : w;
            } else if (push.status !== 0) {
              const w = `Story phase transitions were committed but ${branchConfig.integration} could not be pushed: ${(push.stderr || push.stdout || "").trim()}`;
              resumeWarning = resumeWarning ? `${resumeWarning}\n${w}` : w;
            }
          } else {
            // NEVER report ids that live only in the worktree as released.
            const w =
              `Story phase transitions for ${resumedStories.length} note(s) could not be committed: ` +
              `${committed.error}. They remain uncommitted in the working tree.`;
            resumeWarning = resumeWarning ? `${resumeWarning}\n${w}` : w;
            resumedStories = [];
          }
        }
        const resumeArchiveWarning = archiveFailureWarning(resumedTransition.archiveFailures);
        if (resumeArchiveWarning) {
          resumeWarning = resumeWarning ? `${resumeWarning}\n${resumeArchiveWarning}` : resumeArchiveWarning;
        }
        if (ignoredChangelogWarning) {
          resumeWarning = resumeWarning ? `${resumeWarning}\n${ignoredChangelogWarning}` : ignoredChangelogWarning;
        }
        if (ignoredCoverageWarning) {
          resumeWarning = resumeWarning ? `${resumeWarning}\n${ignoredCoverageWarning}` : ignoredCoverageWarning;
        }
        return {
          ok: true,
          version: newVersion,
          tag: `v${newVersion}`,
          resumed: true,
          releasedStories: resumedStories,
          archived: resumedTransition.archived,
          archiveConflicts: resumedTransition.archiveConflicts,
          archiveFailures: resumedTransition.archiveFailures,
          transitionsInTag: false,
          ...(resumeWarning ? { warning: resumeWarning } : {}),
          metadata: { timestamp },
        };
      }
      // Resume Rows 2 & 3 — the bump exists but merge/tag/push is incomplete. Skip the
      // pre-mutation gate and the bump below; the merge/tag/push stages are each
      // idempotent and converge from whichever step the prior run stopped at.
      //
      // Their notes are the CHANGELOG.md entry committed in the bump commit — the same text
      // that file already carries — never a re-derived string. With no entry there is nothing
      // to publish: refuse here, before the production ff-merge, the tag and both gh calls.
      const pushStatement = integrationSelfPushedCommits > 0
        ? `This run pushed ${integrationSelfPushedCommits} pre-existing commit(s) of ${branchConfig.integration} to origin/${branchConfig.integration} before refusing; none of them was created by this run.`
        : `This run made no push to origin/${branchConfig.integration}.`;
      if (resumeEntryBody === null) {
        const error =
          `Resumed release ${newVersion}: CHANGELOG.md has no "## [${newVersion}] - " entry, so there are no release notes ` +
          `to publish. Refused before the ${branchConfig.production} fast-forward, the tag and any GitHub Release. ` +
          `${pushStatement} Add the entry to CHANGELOG.md in the chore(release): ${newVersion} bump commit (it must remain ` +
          `the HEAD of ${branchConfig.integration} for the release to resume), then re-run rks_release.`;
        try { collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error, reason: "release_notes_resume_entry_missing" }); } catch (e) { /* telemetry is best-effort */ }
        return { ok: false, reason: "release_notes_resume_entry_missing", error, resumed: true, integrationSelfPushed: integrationSelfPushedCommits > 0 };
      }
      // The committed entry is published as-is, so it passes the same denylist as a fresh
      // release's notes, before the production fast-forward, the tag and both GitHub Release
      // calls (backlog.security.publish-refuses-private-terms). The refusal reports what this run
      // actually did (pushStatement), never the fixed "Nothing was changed.", and never a term.
      // `resumed` goes in the result only, not in telemetry (backlog.fix.release-resumable-rerun).
      const resumeDenylist = loadReleaseNotesDenylist(projectRoot, projectJson);
      let resumeRefusal = null;
      if (!resumeDenylist.ok) {
        const { reason, denylistSource, denylistProblem } = resumeDenylist;
        // Built from the source and problem fields (never a term), not by rewriting the
        // denylistInvalid error text, whose fixed closing sentence does not hold here.
        resumeRefusal = {
          reason, denylistSource, denylistProblem,
          error:
            `Resumed release ${newVersion}: the release-notes denylist from ${denylistSource} is invalid (${denylistProblem}). ` +
            `Refused before the ${branchConfig.production} fast-forward, the tag and any GitHub Release. ${pushStatement} ` +
            "Fix the denylist, then re-run rks_release.",
        };
      } else {
        const deniedTerms = findDeniedTerms(resumeEntryBody, resumeDenylist.terms);
        if (deniedTerms.length > 0) {
          resumeRefusal = {
            reason: "release_notes_denied_term", deniedTerms,
            error:
              `Resumed release ${newVersion}: the CHANGELOG.md entry committed in the chore(release): ${newVersion} bump commit ` +
              `contains ${deniedTerms.length} denylisted term occurrence(s): ${deniedTerms.map((h) => `${h.source} entry ${h.index} on line ${h.line}`).join(", ")}. ` +
              `Refused before the ${branchConfig.production} fast-forward, the tag and any GitHub Release. ${pushStatement} ` +
              "Remove them from the entry, then re-run rks_release.",
          };
        }
      }
      if (resumeRefusal) {
        const integrationSelfPushed = integrationSelfPushedCommits > 0;
        try { collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, ...resumeRefusal, integrationSelfPushed }); } catch (e) { /* telemetry is best-effort */ }
        return { ok: false, ...resumeRefusal, resumed: true, integrationSelfPushed };
      }
      notes = resumeEntryBody;
    }

    if (!resuming) {
      // Pre-mutation divergence + tag-existence gate. Runs BEFORE any file write or
      // commit — on any failure the repo is byte-identical to the pre-call state.
      const gateFetch = spawnSync("git", ["fetch", "origin", branchConfig.production], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
      if (releaseSpawnTimedOut(gateFetch)) {
        return releaseTimeoutFailure("fetch_production", `git fetch origin ${branchConfig.production}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, "No version bump was made; re-run rks_release.");
      }
      const gateLocalMain = runGit(projectRoot, ["rev-parse", branchConfig.production]);
      const gateRemoteMain = runGit(projectRoot, ["rev-parse", `origin/${branchConfig.production}`]);
      // (1) Local production branch must not have diverged. Behind-only is fast-forwardable.
      const mainMergeBase = runGit(projectRoot, ["merge-base", branchConfig.production, `origin/${branchConfig.production}`]);
      if (gateLocalMain !== gateRemoteMain && mainMergeBase !== gateLocalMain) {
        return { ok: false, error: `Local ${branchConfig.production} has diverged from origin/${branchConfig.production} (local commits not on origin). Run \`git fetch && git reset --hard origin/${branchConfig.production}\` then retry rks_release.` };
      }
      // (2) integration must fast-forward production: origin/<production> must be an ancestor of integration HEAD.
      const releaseMergeBase = runGit(projectRoot, ["merge-base", `origin/${branchConfig.production}`, branchConfig.integration]);
      if (releaseMergeBase !== gateRemoteMain) {
        return { ok: false, error: `${branchConfig.production} and ${branchConfig.integration} have diverged — ${branchConfig.integration} cannot fast-forward ${branchConfig.production}. Rebase ${branchConfig.integration} onto ${branchConfig.production} (\`git rebase origin/${branchConfig.production} ${branchConfig.integration}\`) then retry rks_release.` };
      }
      // (3) the release tag must not already exist locally or on origin.
      const tagExistsLocal = runGit(projectRoot, ["tag", "--list", `v${newVersion}`]);
      const tagLsRemote = spawnSync("git", ["ls-remote", "--tags", "origin", `v${newVersion}`], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
      // A killed ls-remote says nothing about the tag — never read its empty stdout as "tag absent".
      if (releaseSpawnTimedOut(tagLsRemote)) {
        return releaseTimeoutFailure("ls_remote_tag", `git ls-remote --tags origin v${newVersion}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, `Whether tag v${newVersion} is on origin is unknown; no version bump was made. Re-run rks_release.`);
      }
      if (tagExistsLocal || (tagLsRemote.stdout || "").trim()) {
        return { ok: false, error: `Tag v${newVersion} already exists. Bump version or delete the stale tag before retrying.` };
      }
    }

    // Late, idempotent version bump — the last mutation on staging before checkout main.
    // Idempotent: if staging HEAD is already this release's bump, reuse it (no re-commit).
    const stagingHeadSubject = runGit(projectRoot, ["log", "-1", "--format=%s", branchConfig.integration]);
    const date = new Date().toISOString().split("T")[0];
    // Notes were resolved in the release-notes block before the first network call: the
    // caller's changelog (trimmed) or an applied notesOverride on a fresh run, the committed
    // CHANGELOG.md entry on a resume. There is no fallback.
    if (stagingHeadSubject !== `chore(release): ${newVersion}`) {
      pkg.version = newVersion;
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      // Lockstep bump: keep the workspace sub-packages in version-sync with root so the three
      // package.json files never drift (backlog.chore.codify-semver-versioning-policy). Each write
      // is existsSync-guarded — child projects and test fixtures without these sub-packages must
      // not throw — and only the files that were actually written are staged below.
      const bumpedFiles = ["package.json"];
      for (const rel of ["packages/mcp-rks/package.json", "packages/cli/package.json"]) {
        const subPath = path.join(projectRoot, rel);
        if (!fs.existsSync(subPath)) continue;
        try {
          const subPkg = JSON.parse(fs.readFileSync(subPath, "utf8"));
          subPkg.version = newVersion;
          fs.writeFileSync(subPath, JSON.stringify(subPkg, null, 2) + "\n");
          bumpedFiles.push(rel);
        } catch { /* leave a malformed sub-package.json untouched rather than crash the release */ }
      }
      // Lockfile sync (backlog.fix.release-bump-syncs-package-lock-version): keep the
      // package-lock.json version fields in step with the bump so the next story's npm
      // test/install does not re-sync the lockfile as an unrelated diff. Only the root
      // `version`, `packages[""].version` and the entries of the sub-packages bumped above are
      // touched — dependency entries (resolved, integrity) are left as they are. No lockfile →
      // no-op. A malformed lockfile is left byte-identical and unstaged, and the skip is reported.
      const lockPath = path.join(projectRoot, "package-lock.json");
      if (fs.existsSync(lockPath)) {
        try {
          const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (Object.prototype.hasOwnProperty.call(lock, "version")) lock.version = newVersion;
          if (lock.packages?.[""]) lock.packages[""].version = newVersion;
          for (const rel of bumpedFiles) {
            const dir = path.posix.dirname(rel);
            if (dir === ".") continue;
            if (lock.packages?.[dir]) lock.packages[dir].version = newVersion;
          }
          fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
          bumpedFiles.push("package-lock.json");
        } catch {
          lockfileSyncWarning = `package-lock.json could not be parsed; its version fields were not synced to ${newVersion}. Fix the lockfile and re-sync it manually.`;
          console.error(`[rks_release] ${lockfileSyncWarning}`);
        }
      }
      const changelogPath = path.join(projectRoot, "CHANGELOG.md");
      const entry = `## [${newVersion}] - ${date}\n\n${notes}\n\n`;
      if (fs.existsSync(changelogPath)) {
        const existing = fs.readFileSync(changelogPath, "utf8");
        fs.writeFileSync(changelogPath, entry + existing);
      } else {
        fs.writeFileSync(changelogPath, `# Changelog\n\n${entry}`);
      }
      spawnSync("git", ["add", ...bumpedFiles, "CHANGELOG.md"], { cwd: projectRoot });
      // [skip ci] in the body tells GitHub Actions to skip the workflow on this
      // commit. Combined with the paths-ignore filter in .github/workflows/ci.yml
      // (which catches the bump-only file set: package.json + CHANGELOG.md; package-lock.json,
      // when present, also rides in this commit and is skipped by [skip ci], not paths-ignore), this
      // eliminates 2-3 redundant ~50min CI runs per release on identical content
      // (staging push, main ff-merge, tag push). The literal string `[skip ci]`
      // is canonical; alternatives like `[ci skip]` work too but `[skip ci]` is
      // the one source-grep tests pin against. See backlog.fix.ci-skips-release-bump-commits.
      // THE TRANSITIONS BELONG IN THIS COMMIT. They used to run after the tag and the push
      // and were never staged at all, so every release left the notes dirty in the worktree
      // and `git show v<version>:notes/<id>.md` showed the pre-release phase. Running them
      // here — after the pre-mutation gate, before this commit — makes them tag-reachable
      // and makes the rollbacks below (`reset --hard`) undo them along with the bump.
      freshTransition = await transitionIntegratedStories(projectRoot, newVersion, projectId, transitionFailures);
      freshReleasedStories = freshTransition.releasedStories;
      if (freshReleasedStories.length > 0) {
        // stagePaths, not ids: an archived note is staged as its removed live path plus its new
        // archived path (backlog.fix.release-archives-live-integrated-notes).
        const addNotes = spawnSync("git", ["add", ...freshTransition.stagePaths], { cwd: projectRoot, encoding: "utf8" });
        // Fail CLOSED: an unchecked add is how the transitions went missing from the commit
        // in the first place. A release that cannot stage them must not claim them.
        if (addNotes.status !== 0) {
          return { ok: false, error: `Failed to stage story phase transitions: ${(addNotes.stderr || addNotes.stdout || "").trim()}` };
        }
      }
      const commitResult = spawnSync("git", ["commit", "-m", `chore(release): ${newVersion}`, "-m", "[skip ci]", "-m", provenanceTrailerLine({ defaultTool: "rks_release" })], { cwd: projectRoot, encoding: "utf8" });
      if (commitResult.status !== 0) return { ok: false, error: "Failed to commit version bump" };
      transitionsInTag = true;
    } else {
      // Resume fall-through: the bump commit already exists, so the transitions cannot join
      // it. They get their own commit here. It reaches origin through the integration-branch
      // push this same run performs after the tag push (the `git push origin
      // branchConfig.integration` below) — this branch deliberately does not push twice, and
      // that later push is load-bearing for it. Resume Row 1 returns before reaching that
      // step, which is why it pushes for itself. The subject deliberately does NOT match
      // isReleaseBumpSubject — a later run must not read this commit as an interrupted bump.
      freshTransition = await transitionIntegratedStories(projectRoot, newVersion, projectId, transitionFailures);
      freshReleasedStories = freshTransition.releasedStories;
      if (freshReleasedStories.length > 0) {
        const committed = commitTransitions(projectRoot, freshReleasedStories, newVersion, freshTransition.stagePaths);
        // MEASURED, not assumed. This commit lands on the integration branch BEFORE the
        // ff-merge and the tag below, so it IS inside the tagged history — unlike Resume
        // Row 1, which returns before those steps and therefore reports false. The story
        // text predicted false for both resume paths; the fall-through contradicts it, and
        // the observation wins.
        if (committed.ok) transitionsInTag = true;
        if (!committed.ok) {
          transitionCommitWarning =
            `Story phase transitions for ${freshReleasedStories.length} note(s) could not be committed: ` +
            `${committed.error}. They remain uncommitted in the working tree.`;
          freshReleasedStories = [];
        }
      }
    }

    // Step 3: Checkout production and ff-merge integration (divergence already gated above)
    spawnSync("git", ["checkout", branchConfig.production], { cwd: projectRoot });
    const preMergeMain = runGit(projectRoot, ["rev-parse", "HEAD"]);
    const mergeResult = spawnSync("git", ["merge", "--ff-only", branchConfig.integration], { cwd: projectRoot, encoding: "utf8" });
    if (mergeResult.status !== 0) {
      // FF-merge failed — production HEAD never moved, nothing to undo there.
      // Roll back the version bump commit on the integration branch before returning.
      spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });
      spawnSync("git", ["reset", "--hard", "HEAD~1"], { cwd: projectRoot });
      return { ok: false, error: `Cannot fast-forward ${branchConfig.production} onto ${branchConfig.integration}. Rebase ${branchConfig.integration} onto ${branchConfig.production} first, then retry.` };
    }

    // Step 4: Create tag on main (after successful ff-merge). Idempotent — on a
    // resume the release tag may already exist locally; reuse it instead of failing.
    if (!runGit(projectRoot, ["tag", "--list", `v${newVersion}`])) {
      const tagResult = spawnSync("git", ["tag", "-a", `v${newVersion}`, "-m", `Release ${newVersion}`], { cwd: projectRoot, encoding: "utf8" });
      if (tagResult.status !== 0) {
        // Rollback: reset production to pre-merge state, then undo the bump on integration.
        spawnSync("git", ["reset", "--hard", preMergeMain], { cwd: projectRoot });
        spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });
        // Guarded: only reset integration if HEAD is in fact this release's bump commit.
        if (runGit(projectRoot, ["log", "-1", "--format=%s", "HEAD"]) === `chore(release): ${newVersion}`) {
          spawnSync("git", ["reset", "--hard", "HEAD~1"], { cwd: projectRoot });
        }
        return { ok: false, error: "Failed to create tag" };
      }
    }

    // Step 5: Push production, then the single new release tag (with rollback on failure).
    // Never `git push --tags` — that pushes every local tag and a pre-existing-tag
    // rejection returns non-zero for the whole push, falsely triggering rollback.
    const pushResult = spawnSync("git", ["push", "origin", branchConfig.production], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
    const pushTimedOut = releaseSpawnTimedOut(pushResult);
    if (pushTimedOut || pushResult.status !== 0) {
      // Rollback: delete local tag, reset production, then undo the bump on integration.
      spawnSync("git", ["tag", "-d", `v${newVersion}`], { cwd: projectRoot });
      spawnSync("git", ["reset", "--hard", preMergeMain], { cwd: projectRoot });
      spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });
      // Guarded: only reset integration if HEAD is in fact this release's bump commit.
      if (runGit(projectRoot, ["log", "-1", "--format=%s", "HEAD"]) === `chore(release): ${newVersion}`) {
        spawnSync("git", ["reset", "--hard", "HEAD~1"], { cwd: projectRoot });
      }
      if (pushTimedOut) {
        return releaseTimeoutFailure("push_production", `git push origin ${branchConfig.production}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, `Tag and merge rolled back locally; whether ${branchConfig.production} reached origin is unknown — check origin/${branchConfig.production} before re-running rks_release.`);
      }
      return { ok: false, error: `Push failed: ${pushResult.stderr || "unknown error"}. Tag and merge rolled back.` };
    }
    // Push exactly the new release tag — one ref, cannot be rejected as "already exists".
    const tagPushResult = spawnSync("git", ["push", "origin", `v${newVersion}`], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
    const tagPushTimedOut = releaseSpawnTimedOut(tagPushResult);
    if (tagPushTimedOut || tagPushResult.status !== 0) {
      // Defense-in-depth: a non-zero exit (or a timeout) is not necessarily fatal. If the remote tag
      // already resolves to our local tag SHA, the tag is effectively pushed.
      const localTagSha = runGit(projectRoot, ["rev-parse", `v${newVersion}`]);
      const remoteTagLs = spawnSync("git", ["ls-remote", "--tags", "origin", `v${newVersion}`], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
      if (releaseSpawnTimedOut(remoteTagLs)) {
        // A killed ls-remote is NOT "tag absent": the tag may already be on origin, and production
        // is. Rolling back would delete a local tag origin may hold, so nothing is rolled back. The
        // integration HEAD is still this release's bump, so a re-run resumes from here.
        spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });
        const step = tagPushTimedOut ? "push_tag" : "tag_ls_remote";
        const label = tagPushTimedOut ? `git push origin v${newVersion}` : `git ls-remote --tags origin v${newVersion}`;
        return releaseTimeoutFailure(step, label, RELEASE_GIT_NETWORK_TIMEOUT_MS,
          `${tagPushTimedOut ? "The follow-up git ls-remote also timed out. " : ""}${branchConfig.production} is on origin; whether tag v${newVersion} is on origin is unknown; ${branchConfig.integration} was not pushed. Nothing was rolled back — re-run rks_release to resume.`,
          { productionOnOrigin: true, tagOnOrigin: "unknown", integrationOnOrigin: false });
      }
      const remoteTagSha = (remoteTagLs.stdout || "").trim().split(/\s+/)[0] || "";
      if (remoteTagSha !== localTagSha) {
        spawnSync("git", ["tag", "-d", `v${newVersion}`], { cwd: projectRoot });
        spawnSync("git", ["reset", "--hard", preMergeMain], { cwd: projectRoot });
        spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });
        // Guarded: only reset integration if HEAD is in fact this release's bump commit.
        if (runGit(projectRoot, ["log", "-1", "--format=%s", "HEAD"]) === `chore(release): ${newVersion}`) {
          spawnSync("git", ["reset", "--hard", "HEAD~1"], { cwd: projectRoot });
        }
        if (tagPushTimedOut) {
          return releaseTimeoutFailure("push_tag", `git push origin v${newVersion}`, RELEASE_GIT_NETWORK_TIMEOUT_MS, `ls-remote shows tag v${newVersion} is not on origin. Tag and merge rolled back locally; ${branchConfig.production} was already pushed to origin.`);
        }
        return { ok: false, error: `Tag push failed: ${tagPushResult.stderr || "unknown error"}. Tag and merge rolled back.` };
      }
    }

    // Push the integration branch to keep origin in sync with the version bump commit
    spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });
    const stagingPushResult = spawnSync("git", ["push", "origin", branchConfig.integration], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GIT_NETWORK_TIMEOUT_MS });
    let stagingPushWarning = null;
    if (releaseSpawnTimedOut(stagingPushResult)) {
      // Production and the tag are already on origin (both observed above) — never roll back.
      stagingPushWarning = `Release complete on origin: ${branchConfig.production} and tag v${newVersion} are on origin, but ${branchConfig.integration} is not — git push origin ${branchConfig.integration} timed out after ${RELEASE_GIT_NETWORK_TIMEOUT_MS}ms (step: push_integration). Run: git push origin ${branchConfig.integration}`;
      console.error(`[rks_release] ${stagingPushWarning}`);
    } else if (stagingPushResult.status !== 0) {
      // The production branch and the tag are already pushed — the release is complete on origin.
      // A local rollback is impossible and would corrupt local state. Report ok:true with a warning.
      stagingPushWarning = `Release complete but ${branchConfig.integration} push failed — run: git push origin ${branchConfig.integration}. Details: ${stagingPushResult.stderr?.trim() || "unknown error"}`;
      console.error(`[rks_release] ${stagingPushWarning}`);
    }

    // Step 6: Create GitHub Release (non-fatal — tag and push already succeeded)
    let ghReleaseWarning = null;
    const ghReleaseResult = spawnSync("gh", ["release", "create", `v${newVersion}`, "--title", `v${newVersion}`, "--notes", notes], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GH_TIMEOUT_MS });
    if (releaseSpawnTimedOut(ghReleaseResult)) {
      ghReleaseWarning = `gh release create v${newVersion} timed out after ${RELEASE_GH_TIMEOUT_MS}ms (step: gh_release_create); whether the GitHub Release exists is unknown. Tag v${newVersion} was pushed — check GitHub and create the release manually if missing.`;
      console.error(`[rks_release] ${ghReleaseWarning}`);
    } else if (ghReleaseResult.status !== 0) {
      ghReleaseWarning = `GitHub Release creation failed: ${ghReleaseResult.stderr?.trim() || "unknown error"}. Tag v${newVersion} was pushed — create the release manually on GitHub.`;
      console.error(`[rks_release] ${ghReleaseWarning}`);
    }

    // Step 7: Publish rks-public profile (non-fatal)
    let publishResult;
    try {
      const publishConfig = loadPublishProfiles(projectRoot);
      if (!publishConfig.profiles?.["rks-public"]) {
        publishResult = { skipped: true, reason: "rks-public profile not configured" };
        console.log("[rks_release] rks-public profile not found — skipping publish step");
      } else {
        const remoteEntries = Object.entries(publishConfig.remotes || {});
        const matchingEntry = remoteEntries.find(([name, r]) => r.profile === "rks-public" || name === "rks-public");
        if (!matchingEntry) {
          publishResult = { skipped: true, reason: "no remote configured for rks-public profile" };
          console.log("[rks_release] no remote uses rks-public profile — skipping publish step");
        } else {
          const [remoteName] = matchingEntry;
          try {
            const pubResult = await publish(projectRoot, {
              profile: "rks-public",
              remote: remoteName,
              message: `Release ${newVersion}`,
              projectId,
            });
            publishResult = mapPublishOutcome(pubResult, remoteName);
            if (publishResult.suppressed) {
              console.log(`[rks_release] publish SKIPPED — ${publishResult.reason}`);
            } else if (!publishResult.ok) {
              console.error(`[rks_release] ${publishResult.warning}`);
            }
          } catch (pubErr) {
            const warning = `Publish to ${remoteName} threw: ${pubErr.message}`;
            console.error(`[rks_release] ${warning}`);
            publishResult = { ok: false, warning };
          }
        }
      }
    } catch (profileErr) {
      publishResult = { skipped: true, reason: `failed to load publish profiles: ${profileErr.message}` };
    }

    // Step 7b: display-only GitHub Release on the PUBLIC mirror repo. The rks-public
    // publish above force-pushes a fresh single-commit snapshot (no tags) to the public
    // repo's main, so `gh release create --repo <public> --target main` creates the tag
    // v<version> at the just-published public main HEAD. The Release persists in the
    // public Releases list even after a later publish force-push orphans the commit
    // (display-only — NOT `git checkout`-able on the public repo). Non-fatal + idempotent,
    // and only runs when the publish actually updated public main.
    let publicReleaseWarning = null;
    if (publishResult?.ok) {
      let publicRepo = null;
      // Public target branch comes from the rks-public remote config — never a hardcoded
      // branch literal; fall back to the production branch if the remote omits it.
      let publicBranch = branchConfig.production;
      try {
        const cfg = loadPublishProfiles(projectRoot);
        const entry = Object.entries(cfg.remotes || {}).find(([name, r]) => r.profile === "rks-public" || name === "rks-public");
        const url = entry?.[1]?.url || "";
        const m = url.match(/github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/);
        publicRepo = m ? m[1] : null;
        if (entry?.[1]?.branch) publicBranch = entry[1].branch;
      } catch { publicRepo = null; }
      if (publicRepo) {
        // Idempotent: refresh notes if the release already exists, else create it.
        const exists = spawnSync("gh", ["release", "view", `v${newVersion}`, "--repo", publicRepo], { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GH_TIMEOUT_MS });
        if (releaseSpawnTimedOut(exists)) {
          // Existence unknown — do not guess create vs edit. Non-fatal; refs already pushed stay pushed.
          publicReleaseWarning = `Public GitHub Release on ${publicRepo} skipped: gh release view timed out after ${RELEASE_GH_TIMEOUT_MS}ms (step: gh_public_release_view). Create it manually on GitHub.`;
          console.error(`[rks_release] ${publicReleaseWarning}`);
        } else {
          const ghArgs = exists.status === 0
            ? ["release", "edit", `v${newVersion}`, "--repo", publicRepo, "--notes", notes]
            : ["release", "create", `v${newVersion}`, "--repo", publicRepo, "--target", publicBranch, "--title", `v${newVersion}`, "--notes", notes];
          const pubRelease = spawnSync("gh", ghArgs, { cwd: projectRoot, encoding: "utf8", timeout: RELEASE_GH_TIMEOUT_MS });
          if (releaseSpawnTimedOut(pubRelease)) {
            publicReleaseWarning = `Public GitHub Release on ${publicRepo} timed out after ${RELEASE_GH_TIMEOUT_MS}ms (step: gh_public_release_${ghArgs[1]}); whether it exists is unknown. Check GitHub and create it manually if missing.`;
            console.error(`[rks_release] ${publicReleaseWarning}`);
          } else if (pubRelease.status !== 0) {
            publicReleaseWarning = `Public GitHub Release on ${publicRepo} failed: ${pubRelease.stderr?.trim() || "unknown error"}. Create it manually on GitHub.`;
            console.error(`[rks_release] ${publicReleaseWarning}`);
          }
        }
      } else {
        publicReleaseWarning = "Public GitHub Release skipped — could not resolve public repo slug from the rks-public remote.";
        console.error(`[rks_release] ${publicReleaseWarning}`);
      }
    }

    spawnSync("git", ["checkout", branchConfig.integration], { cwd: projectRoot });

    // The transitions already ran — into the bump commit on the fresh path, into their own
    // commit on the resume fall-through. Running them here is what left every release with a
    // dirty tree and a tag whose notes still read `integrated`.
    const releasedStories = freshReleasedStories;

    const result = { ok: true, version: newVersion, tag: `v${newVersion}`, releasedStories, archived: freshTransition.archived, archiveConflicts: freshTransition.archiveConflicts, archiveFailures: freshTransition.archiveFailures, transitionsInTag, publishResult, metadata: { timestamp } };
    if (resuming) result.resumed = true;
    if (stagingPushWarning) result.warning = stagingPushWarning;
    if (ghReleaseWarning) result.warning = result.warning ? `${result.warning}\n${ghReleaseWarning}` : ghReleaseWarning;
    if (publicReleaseWarning) result.warning = result.warning ? `${result.warning}\n${publicReleaseWarning}` : publicReleaseWarning;
    // Appended, never assigned: an earlier warning in this chain must not be dropped.
    if (transitionCommitWarning) result.warning = result.warning ? `${result.warning}\n${transitionCommitWarning}` : transitionCommitWarning;
    // A failed archive is a known degradation: logged by transitionIntegratedStories and disclosed here.
    const freshArchiveWarning = archiveFailureWarning(freshTransition.archiveFailures);
    if (freshArchiveWarning) result.warning = result.warning ? `${result.warning}\n${freshArchiveWarning}` : freshArchiveWarning;
    if (lockfileSyncWarning) result.warning = result.warning ? `${result.warning}\n${lockfileSyncWarning}` : lockfileSyncWarning;
    if (resuming && ignoredChangelogWarning) result.warning = result.warning ? `${result.warning}\n${ignoredChangelogWarning}` : ignoredChangelogWarning;
    if (ignoredCoverageWarning) result.warning = result.warning ? `${result.warning}\n${ignoredCoverageWarning}` : ignoredCoverageWarning;
    // A candidate (a phase: integrated note on a fresh run, coverage or notesOverride waiver alike)
    // whose transition failed is not released: disclose it, so it does not pass silently.
    if (!resuming && releaseCandidates) {
      const untransitioned = releaseCandidates.map((c) => c.storyId).filter((id) => !releasedStories.includes(id));
      if (untransitioned.length > 0) {
        const notesClause = notesOverrideApplied
          ? "The release notes were waived by notesOverride, so they do not describe them."
          : "The published notes may describe them although they are not released.";
        const named = untransitioned.map((id) => (transitionFailures[id] ? `${id} (${transitionFailures[id]})` : id));
        const w = `${untransitioned.length} release candidate(s) were not transitioned to released: ${named.join(", ")}. ${notesClause}`;
        result.warning = result.warning ? `${result.warning}\n${w}` : w;
      }
    }
    if (appliedNotesCoverage) result.notesCoverage = appliedNotesCoverage;
    if (appliedNotesExclusions) result.notesExcludedStories = appliedNotesExclusions;
    const releaseSha = (() => { try { return runGit(projectRoot, ["rev-parse", "--short", `v${newVersion}^{}`]); } catch (e) { return null; } })();
    try { collector.emit("release.complete", projectId, { version: newVersion, tag: `v${newVersion}`, sha: releaseSha, bump: version, branch: currentBranch, durationMs: Date.now() - releaseStartMs, changelogLines: notes.split("\n").length, ...(overrideApplied ? { ciGateOverridden: true, overrideReason: enforcementOverride.reason } : {}), ...(publishResult?.suppressed ? { publishSuppressed: true, publishSuppressedReason: publishResult.reason } : {}), ...(notesOverrideApplied ? { notesOverridden: true, notesOverrideReason: notesOverride.reason.trim() } : {}), ...(appliedNotesCoverage ? { notesCoverage: appliedNotesCoverage } : {}), ...(appliedNotesExclusions ? { notesExcludedStories: appliedNotesExclusions } : {}) }); } catch (e) { /* telemetry is best-effort */ }
    return result;
  } catch (error) {
    try { if (!dryRun) collector.emit("release.failed", projectId, { version, durationMs: Date.now() - releaseStartMs, error: error.message || String(error) }); } catch (e) { /* telemetry is best-effort */ }
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runSyncStaging({ projectRoot, strategy = "auto", projectRecord = null, projectJson = null }) {
  const timestamp = new Date().toISOString();
  // push-only is a separate, publish-only path (backlog.fix.governed-push-ahead-only-integration-branch).
  // Dispatched before any git call so the untokened strategies below are unchanged.
  if (strategy === "push-only") return runPushOnlyIntegration({ projectRoot, projectRecord, projectJson, timestamp });
  try {
    const currentBranch = runGit(projectRoot, ["branch", "--show-current"]);
    if (currentBranch !== "staging") return { ok: false, error: "Must be on staging branch to sync" };

    const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
    if (status.stdout.trim()) return { ok: false, error: "Working tree not clean - commit or stash first" };

    spawnSync("git", ["fetch", "origin", "staging"], { cwd: projectRoot });

    const countResult = spawnSync("git", ["rev-list", "--left-right", "--count", "staging...origin/staging"], { cwd: projectRoot, encoding: "utf8" });
    if (countResult.status !== 0) return { ok: false, error: "Failed to compare with origin/staging" };

    const [ahead, behind] = countResult.stdout.trim().split(/\s+/).map(Number);

    if (ahead === 0 && behind === 0) return { ok: true, state: "equivalent", action: "none", metadata: { timestamp } };
    if (ahead > 0 && behind === 0) {
      const pushAheadResult = spawnSync("git", ["push", "origin", "staging"], { cwd: projectRoot, encoding: "utf8" });
      if (pushAheadResult.status !== 0) {
        return { ok: false, error: "staging_ahead_push_failed", message: pushAheadResult.stderr || "Push failed" };
      }
      return { ok: true, state: "ahead", ahead, action: "pushed", pushed: ahead, metadata: { timestamp } };
    }

    if (behind > 0 && ahead === 0) {
      const pullResult = spawnSync("git", ["pull", "--ff-only", "origin", "staging"], { cwd: projectRoot, encoding: "utf8" });
      if (pullResult.status !== 0) return { ok: false, error: "Failed to fast-forward" };
      return { ok: true, state: "behind", behind, action: "pulled", metadata: { timestamp } };
    }

    const effectiveStrategy = strategy === "auto" ? "rebase" : strategy;
    console.error(`[rks_sync_staging] ${timestamp} diverged (ahead=${ahead}, behind=${behind}), using ${effectiveStrategy}`);

    if (effectiveStrategy === "rebase") {
      const rebaseResult = spawnSync("git", ["rebase", "origin/staging"], { cwd: projectRoot, encoding: "utf8" });
      if (rebaseResult.status !== 0) {
        const conflictStatus = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
        const conflictFiles = conflictStatus.stdout.split("\n").filter(l => l.startsWith("UU")).map(l => l.slice(3));
        if (conflictFiles.length > 0) {
          spawnSync("git", ["rebase", "--abort"], { cwd: projectRoot });
          return { ok: false, state: "diverged", conflicts: conflictFiles, strategy: effectiveStrategy };
        }
        return { ok: false, error: rebaseResult.stderr || "Rebase failed" };
      }
    } else {
      const mergeResult = spawnSync("git", ["merge", "origin/staging", "--no-edit", ...provenanceMergeMessageArgs("Merge remote-tracking branch 'origin/staging'", { defaultTool: "rks_sync_staging" })], { cwd: projectRoot, encoding: "utf8" });
      if (mergeResult.status !== 0) {
        const conflictStatus = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
        const conflictFiles = conflictStatus.stdout.split("\n").filter(l => l.startsWith("UU")).map(l => l.slice(3));
        if (conflictFiles.length > 0) {
          spawnSync("git", ["merge", "--abort"], { cwd: projectRoot });
          return { ok: false, state: "diverged", conflicts: conflictFiles, strategy: effectiveStrategy };
        }
        return { ok: false, error: mergeResult.stderr || "Merge failed" };
      }
    }

    return { ok: true, state: "diverged", ahead, behind, action: effectiveStrategy, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

// ── push-only (governed publish) ───────────────────────────────────────────
// Lives BELOW runSyncStaging on purpose: tests/integration/git-release.test.mjs slices the
// runRelease..runSyncStaging window and pins it free of branch-name literals.

/**
 * The dedicated notes-only predicate for push-only. A path is publishable iff it is a
 * top-level Dendron note: `notes/` is a FIXED literal (never resolveNotesDir, which honours
 * env overrides that would widen what is publishable), anchored at both ends and
 * case-sensitive. Deliberately NOT isCiIgnored: that list admits package.json,
 * CHANGELOG.md and .rks/ config, and it answers a different question ("will CI run").
 */
const PUBLISHABLE_NOTE_PATH = /^notes\/[^/]+\.md$/;
export function isPublishableNotePath(file) {
  return typeof file === "string" && file.length > 0 && PUBLISHABLE_NOTE_PATH.test(file);
}

const PUSH_ONLY_GIT_TIMEOUT_MS = 60_000;

async function runPushOnlyIntegration({ projectRoot, projectRecord, projectJson, timestamp }) {
  const git = (args) => spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", timeout: PUSH_ONLY_GIT_TIMEOUT_MS });
  const out = (r) => ((r && typeof r.stdout === "string") ? r.stdout : "");
  const errText = (r) => ((r && (r.stderr || r.stdout)) || "").toString().trim();
  const refuse = (reason, message, extra = {}) => ({ ok: false, strategy: "push-only", error: reason, reason, message, ...extra, metadata: { timestamp } });
  try {
    const branchConfig = getBranchConfig(projectRecord, projectJson);
    const integration = branchConfig.integration;
    const production = branchConfig.production;
    if (!integration || !production || integration === production) {
      return refuse(
        "integration_equals_production",
        `push-only refused: the integration branch (${integration}) is the production branch (${production}). push-only never publishes production.`,
        { integration, production },
      );
    }

    const branchResult = git(["branch", "--show-current"]);
    if (!branchResult || branchResult.status !== 0) {
      return refuse("branch_unknown", `push-only refused: could not determine the current branch. ${errText(branchResult)}`.trim());
    }
    const currentBranch = out(branchResult).trim();
    if (currentBranch === production) {
      return refuse("on_production_branch", `push-only refused: checked out on the production branch ${production}.`, { currentBranch, integration, production });
    }
    if (currentBranch !== integration) {
      return refuse("wrong_branch", `push-only refused: must be on the integration branch ${integration} (on '${currentBranch}').`, { currentBranch, integration });
    }

    const status = git(["status", "--porcelain"]);
    if (!status || status.status !== 0) {
      return refuse("status_failed", `push-only refused: git status failed. ${errText(status)}`.trim());
    }
    if (out(status).trim()) {
      return refuse("dirty_tree", "push-only refused: working tree not clean - commit or stash first.");
    }

    // A failed fetch must refuse: comparing against a stale origin/<integration> could
    // report "ahead only" for a branch that origin has since moved past.
    const fetch = git(["fetch", "origin", integration]);
    if (!fetch || fetch.status !== 0) {
      return refuse("fetch_failed", `push-only refused: git fetch origin ${integration} failed. ${errText(fetch)}`.trim(), { integration });
    }

    // Record the verified SHA ONCE. Every reported field and the push refspec derive from it.
    const headResult = git(["rev-parse", "HEAD"]);
    const sha = out(headResult).trim();
    if (!headResult || headResult.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
      return refuse("head_unresolved", "push-only refused: could not resolve the local HEAD SHA.");
    }
    const remoteRef = `origin/${integration}`;
    const range = `${remoteRef}..${sha}`;

    const count = git(["rev-list", "--left-right", "--count", `${sha}...${remoteRef}`]);
    if (!count || count.status !== 0) {
      return refuse("compare_failed", `push-only refused: failed to compare ${integration} with ${remoteRef}. ${errText(count)}`.trim(), { integration });
    }
    const [ahead, behind] = out(count).trim().split(/\s+/).map(Number);
    if (!Number.isInteger(ahead) || !Number.isInteger(behind)) {
      return refuse("compare_failed", "push-only refused: unparseable ahead/behind count from git rev-list.", { integration });
    }
    if (ahead === 0 && behind === 0) {
      return { ok: true, strategy: "push-only", state: "equivalent", action: "none", integration, sha, pushed: 0, commits: [], paths: [], metadata: { timestamp } };
    }
    if (behind > 0 && ahead === 0) {
      return refuse("behind", `push-only refused: local ${integration} is behind ${remoteRef} by ${behind}. push-only never pulls.`, { state: "behind", ahead, behind, integration });
    }
    if (behind > 0) {
      return refuse("diverged", `push-only refused: ${integration} has diverged from ${remoteRef} (ahead ${ahead}, behind ${behind}). push-only never rebases or merges.`, { state: "diverged", ahead, behind, integration });
    }

    // A merge commit lists no files under per-commit --name-only, so it cannot be classified.
    const merges = git(["rev-list", "--merges", range]);
    if (!merges || merges.status !== 0) {
      return refuse("classify_failed", `push-only refused: could not list merge commits in ${range}. ${errText(merges)}`.trim(), { integration });
    }
    const mergeShas = out(merges).split("\n").map(l => l.trim()).filter(Boolean);
    if (mergeShas.length > 0) {
      return refuse("merge_commit_in_range", `push-only refused: ${range} contains merge commit(s), which cannot be classified.`, { mergeCommits: mergeShas, integration });
    }

    const log = git(["log", "--reverse", "--format=%H%x1f%s", range]);
    if (!log || log.status !== 0) {
      return refuse("classify_failed", `push-only refused: could not list commits in ${range}. ${errText(log)}`.trim(), { integration });
    }
    const commits = out(log).split("\n").filter(Boolean).map((line) => {
      const i = line.indexOf("\x1f");
      return i === -1 ? { sha: line.trim(), subject: "" } : { sha: line.slice(0, i).trim(), subject: line.slice(i + 1) };
    });

    // Classify the UNION of the net diff and every commit's own paths. --no-renames makes a
    // move out of packages/ show its source; the per-commit listing catches add-then-remove.
    const netDiff = git(["diff", "--name-only", "--no-renames", remoteRef, sha]);
    const perCommit = git(["log", "--name-only", "--no-renames", "--format=", range]);
    if (!netDiff || netDiff.status !== 0 || !perCommit || perCommit.status !== 0) {
      return refuse("classify_failed", `push-only refused: could not list changed paths in ${range}.`, { integration });
    }
    const paths = [...new Set(
      [...out(netDiff).split("\n"), ...out(perCommit).split("\n")]
        .map(l => l.replace(/\r$/, ""))
        .filter(l => l.length > 0),
    )].sort();
    const offendingPaths = paths.filter(p => !isPublishableNotePath(p));
    if (offendingPaths.length > 0) {
      return refuse(
        "non_notes_paths",
        `push-only refused: ${offendingPaths.length} path(s) in ${range} are not top-level notes (notes/<name>.md). Ship them through a PR instead.`,
        { offendingPaths, integration },
      );
    }

    // SHA-pinned, non-force push: publishes exactly the verified commit, never a moved ref.
    const pushResult = git(["push", "origin", `${sha}:refs/heads/${integration}`]);
    if (!pushResult || pushResult.status !== 0) {
      return refuse("push_failed", `push-only: publishing to origin/${integration} failed. ${errText(pushResult)}`.trim(), { integration, sha });
    }

    // Report from observation, not intent: the remote ref must equal the recorded SHA.
    const ls = git(["ls-remote", "origin", `refs/heads/${integration}`]);
    if (!ls || ls.status !== 0) {
      return refuse("remote_unconfirmed", `push-only: could not read origin refs/heads/${integration} after the push. ${errText(ls)}`.trim(), { integration, sha });
    }
    const remoteSha = (out(ls).trim().split(/\s+/)[0] || "").trim();
    if (remoteSha !== sha) {
      return refuse("remote_mismatch", `push-only: origin refs/heads/${integration} is ${remoteSha || "(absent)"} after the push, expected ${sha}.`, { integration, sha, remoteSha: remoteSha || null });
    }

    return {
      ok: true,
      strategy: "push-only",
      state: "ahead",
      action: "pushed",
      integration,
      sha,
      ahead,
      pushed: commits.length,
      commits,
      paths,
      metadata: { timestamp },
    };
  } catch (error) {
    return refuse("push_only_error", error.message || String(error));
  }
}

export async function runResolveConflict({ projectRoot, strategy = "theirs", files = [] }) {
  const timestamp = new Date().toISOString();
  try {
    const mergeHead = path.join(projectRoot, ".git", "MERGE_HEAD");
    const rebaseDir = path.join(projectRoot, ".git", "rebase-merge");
    const inMerge = fs.existsSync(mergeHead);
    const inRebase = fs.existsSync(rebaseDir);

    if (!inMerge && !inRebase) {
      const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
      const conflicts = status.stdout.split("\n").filter(l => l.startsWith("UU") || l.startsWith("AA") || l.startsWith("DD"));
      if (conflicts.length === 0) return { ok: false, error: "No merge/rebase in progress and no conflicts detected" };
    }

    console.error(`[rks_resolve_conflict] ${timestamp} strategy=${strategy} files=${files.length || "all"}`);

    if (strategy === "abort") {
      if (inMerge) { spawnSync("git", ["merge", "--abort"], { cwd: projectRoot }); return { ok: true, action: "merge_aborted", metadata: { timestamp } }; }
      else if (inRebase) { spawnSync("git", ["rebase", "--abort"], { cwd: projectRoot }); return { ok: true, action: "rebase_aborted", metadata: { timestamp } }; }
      return { ok: false, error: "No merge/rebase to abort" };
    }

    const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
    const conflictedFiles = status.stdout.split("\n")
      .filter(l => l.startsWith("UU") || l.startsWith("AA") || l.startsWith("DD") || l.startsWith("AU") || l.startsWith("UA"))
      .map(l => l.slice(3).trim());

    if (conflictedFiles.length === 0) return { ok: false, error: "No conflicted files found" };

    const toResolve = files.length > 0 ? conflictedFiles.filter(f => files.includes(f)) : conflictedFiles;
    if (toResolve.length === 0) return { ok: false, error: "Specified files not in conflict", conflictedFiles };

    const resolved = [];
    for (const file of toResolve) {
      const checkoutArg = strategy === "ours" ? "--ours" : "--theirs";
      const result = spawnSync("git", ["checkout", checkoutArg, file], { cwd: projectRoot, encoding: "utf8" });
      if (result.status !== 0) return { ok: false, error: `Failed to resolve ${file}: ${result.stderr}` };
      spawnSync("git", ["add", file], { cwd: projectRoot });
      resolved.push(file);
    }

    const remainingStatus = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
    const remaining = remainingStatus.stdout.split("\n").filter(l => l.startsWith("UU") || l.startsWith("AA") || l.startsWith("DD")).length;

    if (remaining === 0) {
      if (inMerge) {
        const r = spawnSync("git", ["commit", "--no-edit", ...provenanceMergeMsgTrailerArgs(projectRoot, { defaultTool: "rks_resolve_conflict" })], { cwd: projectRoot, encoding: "utf8" });
        if (r.status !== 0) return { ok: false, error: "Failed to complete merge commit", resolved };
        return { ok: true, action: "merge_completed", resolved, metadata: { timestamp } };
      } else if (inRebase) {
        const r = spawnSync("git", ["rebase", "--continue"], { cwd: projectRoot, encoding: "utf8" });
        if (r.status !== 0) return { ok: true, action: "rebase_needs_continue", resolved, hint: "Run git rebase --continue", metadata: { timestamp } };
        return { ok: true, action: "rebase_completed", resolved, metadata: { timestamp } };
      }
    }

    return { ok: true, action: "partially_resolved", resolved, remaining, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runPromote({ projectRoot, projectId, from, to, push = true }) {
  const timestamp = new Date().toISOString();
  const promoteStartMs = Date.now();
  const promoteCollector = ensureTelemetryStorage(projectRoot);

  let branchConfig = { working: "staging", integration: "staging", production: "main" };
  if (projectId) {
    try {
      const context = await loadContext(projectId);
      branchConfig = getBranchConfig(context.record, context.projectJson);
    } catch (e) {
      console.warn(`[rks_promote] Failed to load context for ${projectId}, using defaults`);
    }
  }

  const sourceBranch = from || getCurrentBranch(projectRoot);
  const targetBranch = to || branchConfig.integration;

  console.error(`[rks_promote] ${timestamp} promoting ${sourceBranch} → ${targetBranch}`);

  try { promoteCollector.emit("promote.start", projectId || "unknown", { source: sourceBranch, target: targetBranch, projectId: projectId || "unknown" }); } catch (e) { /* telemetry is best-effort */ }

  if (sourceBranch === targetBranch) {
    try { promoteCollector.emit("promote.failed", projectId || "unknown", { source: sourceBranch, target: targetBranch, durationMs: Date.now() - promoteStartMs, error: `Cannot promote ${sourceBranch} to itself` }); } catch (e) { /* telemetry is best-effort */ }
    return { ok: false, error: `Cannot promote ${sourceBranch} to itself` };
  }

  try {
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" });
    const statusFailure = describeStatusFailure(status);
    if (statusFailure) {
      // Returned, not thrown: the catch below checks out the source branch.
      const error = `Cannot promote: ${statusFailure}`;
      try { promoteCollector.emit("promote.failed", projectId || "unknown", { source: sourceBranch, target: targetBranch, durationMs: Date.now() - promoteStartMs, error }); } catch (e) { /* telemetry is best-effort */ }
      return { ok: false, error };
    }
    if (status.stdout.trim()) {
      try { promoteCollector.emit("promote.failed", projectId || "unknown", { source: sourceBranch, target: targetBranch, durationMs: Date.now() - promoteStartMs, error: "Uncommitted changes - commit or stash first" }); } catch (e) { /* telemetry is best-effort */ }
      return { ok: false, error: "Uncommitted changes - commit or stash first" };
    }

    runGit(projectRoot, ["checkout", targetBranch]);
    try { runGit(projectRoot, ["pull", "--ff-only", "origin", targetBranch]); } catch (e) { /* continue */ }

    const mergeResult = spawnSync("git", ["merge", sourceBranch, "--no-edit", ...provenanceMergeMessageArgs(`Merge branch '${sourceBranch}' into ${targetBranch}`, { defaultTool: "rks_promote" })], { cwd: projectRoot, encoding: "utf8" });

    if (mergeResult.status !== 0) {
      spawnSync("git", ["merge", "--abort"], { cwd: projectRoot });
      runGit(projectRoot, ["checkout", sourceBranch]);
      try { promoteCollector.emit("promote.failed", projectId || "unknown", { source: sourceBranch, target: targetBranch, durationMs: Date.now() - promoteStartMs, error: "Merge conflict detected" }); } catch (e) { /* telemetry is best-effort */ }
      return { ok: false, error: "Merge conflict detected", from: sourceBranch, to: targetBranch, hint: "Resolve conflicts manually or use rks_resolve_conflict" };
    }

    const mergeCommit = runGit(projectRoot, ["rev-parse", "--short", "HEAD"]);

    let pushed = false;
    if (push) {
      const pushResult = spawnSync("git", ["push", "origin", targetBranch], { cwd: projectRoot, encoding: "utf8" });
      pushed = pushResult.status === 0;
      if (!pushed) console.warn(`[rks_promote] Push failed: ${pushResult.stderr}`);
    }

    runGit(projectRoot, ["checkout", sourceBranch]);

    try { promoteCollector.emit("promote.complete", projectId || "unknown", { source: sourceBranch, target: targetBranch, durationMs: Date.now() - promoteStartMs, commitId: mergeCommit }); } catch (e) { /* telemetry is best-effort */ }
    return { ok: true, action: "promoted", from: sourceBranch, to: targetBranch, mergeCommit, pushed, branchConfig, metadata: { timestamp } };
  } catch (error) {
    try { runGit(projectRoot, ["checkout", sourceBranch]); } catch (e) { /* ignore */ }
    try { promoteCollector.emit("promote.failed", projectId || "unknown", { source: sourceBranch, target: targetBranch, durationMs: Date.now() - promoteStartMs, error: error.message || String(error) }); } catch (e) { /* telemetry is best-effort */ }
    return { ok: false, error: error.message || String(error) };
  }
}

export async function runBranchRepair({ projectRoot, branch, target, dryRun = false, confirm = false }) {
  const timestamp = new Date().toISOString();
  const effectiveTarget = target || `origin/${branch}`;
  console.error(`[rks_branch_repair] ${timestamp} branch=${branch} target=${effectiveTarget} dryRun=${dryRun} confirm=${confirm}`);

  try {
    const originalBranch = getCurrentBranch(projectRoot);

    try { runGit(projectRoot, ["fetch", "origin"]); } catch (e) { /* continue */ }

    try { runGit(projectRoot, ["rev-parse", "--verify", effectiveTarget]); } catch (e) {
      return { ok: false, error: `Target '${effectiveTarget}' does not exist`, hint: "Check that the remote branch exists and you have fetched latest" };
    }

    const localBranches = runGit(projectRoot, ["branch", "--list", branch]);
    if (!localBranches.trim()) return { ok: false, error: `Branch '${branch}' does not exist locally`, hint: "Use rks_git_branch to create it, or checkout a remote tracking branch" };

    const currentHead = runGit(projectRoot, ["rev-parse", "--short", branch]);
    const targetHead = runGit(projectRoot, ["rev-parse", "--short", effectiveTarget]);

    if (currentHead === targetHead) return { ok: true, branch, action: "already_at_target", currentHead, targetHead, metadata: { timestamp } };

    const commitsOutput = runGit(projectRoot, ["log", "--oneline", `${effectiveTarget}..${branch}`]);
    const commitsToRemove = commitsOutput.split("\n").filter(Boolean).map(line => {
      const [sha, ...messageParts] = line.split(" ");
      return { sha, message: messageParts.join(" ") };
    });

    if (dryRun) return { ok: true, dryRun: true, branch, currentHead, targetHead, commitsToRemove, hint: "Run with confirm: true to apply this repair", metadata: { timestamp } };

    if (!confirm) return { ok: false, error: "Branch repair requires confirmation", branch, currentHead, targetHead, commitsToRemove, hint: "Run with confirm: true to apply this repair, or dryRun: true to preview" };

    if (originalBranch !== branch) runGit(projectRoot, ["checkout", branch]);
    runGit(projectRoot, ["reset", "--hard", effectiveTarget]);
    if (originalBranch !== branch) runGit(projectRoot, ["checkout", originalBranch]);

    return { ok: true, branch, previousHead: currentHead, newHead: targetHead, commitsRemoved: commitsToRemove.length, returnedTo: originalBranch !== branch ? originalBranch : undefined, metadata: { timestamp } };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}
