/**
 * Planner-note commit helpers for the rks_refine_apply handler in server/handlers/planner.mjs.
 *
 * They live here, not in the handler file, because a handler family file may declare one named
 * function (tests/unit/server-handler-planner.test.mjs PL-TR16). Moved as-is from
 * server/handlers/planner.mjs by backlog.fix.planner-handler-helpers-move-out.
 */
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { commitAndEmbedNote, takeNoteSnapshot, noteWriteSet, recordStagedEntry, noteGitEnv, restoreNoteIndex, writeNoteIndexEntry } from "../shared/commit-and-embed-note.mjs";
import { buildDendronCommitMessage } from "../shared/dendron-commit-message.mjs";
import { comparePlannerNoteTexts, PLANNER_NOTE_PRETTIER_IGNORE_LINE } from "../shared/planner-note.mjs";

/**
 * backlog.fix.approved-story-refine-to-planner-note: read the committed planner note back from HEAD.
 * A pre-commit hook (for example Prettier) may have rewritten it. When the hook only reformatted it
 * (same frontmatter values, same items; see comparePlannerNoteTexts), report hookChanged: false and
 * name the path in hookReformatted. Otherwise report hookChanged: true, list the items the hook
 * changed, dropped or added, and OFFER a .prettierignore line. Nothing is written here: the line is applied only with the
 * user's consent. plan_ready checks the anchors against their files and stops with
 * planner_note_changed_by_hook when one no longer matches.
 */
export function plannerNoteHookReadBack(projectRoot, relPath, writtenText) {
  const shown = spawnSync("git", ["show", `HEAD:${relPath.split(path.sep).join("/")}`], { cwd: projectRoot, encoding: "utf8", timeout: 15_000 });
  if (shown.status !== 0 || typeof shown.stdout !== "string") {
    return { hookChanged: null, hookReadBackError: (shown.stderr || shown.error?.message || "git show failed").trim() };
  }
  if (typeof writtenText !== "string" || shown.stdout === writtenText) return { hookChanged: false };
  // backlog.fix.restore-result-survives-formatter: a byte change that keeps every frontmatter value
  // and every item (and that the hook added back) is a reformat. It is reported as information,
  // never hidden, and gets no .prettierignore offer.
  let disk;
  try { disk = fs.readFileSync(path.join(projectRoot, relPath), "utf8"); } catch { disk = null; }
  const compared = comparePlannerNoteTexts({ written: writtenText, committed: shown.stdout, disk });
  if (compared.same) return { hookChanged: false, hookReformatted: [relPath.split(path.sep).join("/")] };
  return {
    hookChanged: true,
    hookChangedItems: compared.changedItems,
    hookFailedChecks: compared.failedChecks,
    hookFrontmatterMatches: compared.frontmatterMatches,
    hookDiskMatchesHead: compared.diskMatches,
    ...(compared.newOrphanFences.length > 0 ? { hookOrphanFences: compared.newOrphanFences } : {}),
    prettierIgnoreOffer: {
      file: ".prettierignore",
      line: PLANNER_NOTE_PRETTIER_IGNORE_LINE,
      note: "Offered only. Add this line only if the user agrees. rks did not write it.",
    },
  };
}

/**
 * backlog.fix.restore-story-staled-by-refine: commit the restored story and the planner note in one
 * commit, then check that git holds exactly what restore wrote.
 *
 * - No commit landed (for example a pre-commit hook refused it): both files and their index entries
 *   are put back as they were before the apply, and the result is ok: false, status
 *   restore_commit_failed. The story is stale again, so a later rks_refine can suggest the restore
 *   again.
 * - HEAD moved but our commit cannot be confirmed: ok: false, status restore_commit_unknown. The
 *   files are left alone, because HEAD may already hold them.
 * - The commit landed but a hook changed either file (in the commit or on disk): ok: false, status
 *   restore_changed_by_hook. The commit stays; the result names the changed paths.
 *
 * storyBefore and plannerBefore are the bytes before the apply (plannerBefore is null when there
 * was no planner note).
 */
export async function commitRestoredStory({ res, projectRoot, storyRel, tool, problemId, storyBefore, plannerBefore }) {
  const plannerRel = res.plannerNotePath;
  const abs = (rel) => path.join(projectRoot, rel);
  const fail = (status, message, extra = {}) => Object.assign(res, { ok: false, status, commitOk: false, message, ...extra });
  let storyWritten;
  let plannerWritten;
  try {
    storyWritten = fs.readFileSync(abs(storyRel));
    plannerWritten = fs.readFileSync(abs(plannerRel));
  } catch (err) {
    return fail("restore_commit_failed", `The restored files could not be read back before the commit: ${err?.message || String(err)}. Nothing was committed.`);
  }
  const headNow = () => {
    const r = spawnSync("git", ["rev-parse", "-q", "--verify", "HEAD"], { cwd: projectRoot, env: noteGitEnv(), encoding: "utf8", timeout: 15_000 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const headBefore = headNow();

  // Put both files and their index entries back as they were before the apply.
  const putBack = (record) => {
    const problems = [];
    try { fs.writeFileSync(abs(storyRel), storyBefore); } catch (err) { problems.push(`story: ${err?.message || err}`); }
    try {
      if (plannerBefore) fs.writeFileSync(abs(plannerRel), plannerBefore);
      else fs.rmSync(abs(plannerRel), { force: true });
    } catch (err) { problems.push(`planner note: ${err?.message || err}`); }
    if (record) {
      problems.push(...restoreNoteIndex(record));
      // A planner note that did not exist before stays staged after restoreNoteIndex. Its file is
      // gone now, so remove the entry too.
      try {
        if (!plannerBefore && (record.before.get(plannerRel) || []).length === 0 && !record.headBefore.get(plannerRel)) {
          writeNoteIndexEntry(projectRoot, plannerRel, [], record.prefix);
        }
      } catch (err) { problems.push(`planner note index entry: ${err?.message || err}`); }
    }
    return problems;
  };

  let record = null;
  let committed;
  try {
    const snapshot = takeNoteSnapshot(projectRoot, noteWriteSet(projectRoot, storyRel, [plannerRel]));
    if (!snapshot.ok) throw new Error(snapshot.error);
    record = snapshot.record;
    // argv, no shell. If the planner note cannot be staged, nothing is committed.
    const staged = spawnSync("git", ["add", "--", plannerRel], { cwd: projectRoot, env: noteGitEnv(), encoding: "utf8", timeout: 15_000 });
    if (staged.error || staged.status !== 0) {
      throw new Error(`staging ${plannerRel} failed: ${(staged.stderr || staged.error?.message || "").trim()}`);
    }
    recordStagedEntry(record, plannerRel);
    committed = await commitAndEmbedNote({
      projectRoot,
      notePath: storyRel,
      commitMessage: buildDendronCommitMessage(tool, problemId),
      noteRecord: record,
      provenanceTool: tool,
      extraStagePaths: [plannerRel],
    });
  } catch (err) {
    committed = { commitOk: false, commitError: err?.message || String(err) };
  }
  for (const key of ["commitOk", "commitId", "commitError", "commitWarning", "committedPaths", "noteClean", "dirtyPaths"]) {
    if (committed[key] !== undefined) res[key] = committed[key];
  }

  if (committed.commitOk !== true) {
    const commitError = committed.commitError || "the commit did not happen";
    if (headBefore === null || headNow() !== headBefore) {
      return fail("restore_commit_unknown",
        `The restore commit failed (${commitError}), and HEAD moved, so it is not known what was committed. ` +
        "The restored files were left as they are. Check git log and the two files before going on.",
        { commitError });
    }
    const problems = putBack(record);
    return fail("restore_commit_failed",
      `The restore commit failed (${commitError}). ` +
      (problems.length === 0
        ? "The story and the planner note were put back as they were before the apply, so the story is still stale and nothing changed."
        : `Putting the files back did not fully work: ${problems.join("; ")}.`),
      { commitError, filesRestored: problems.length === 0 });
  }

  // The commit landed. The story must hold exactly the approved bytes, in git and on disk. The
  // planner note is new text rks wrote, so a hook may reformat it: it is judged by its frontmatter
  // values and its items (comparePlannerNoteTexts), and a reformat is reported in hookReformatted.
  const changed = [];
  const hookReformatted = [];
  for (const [rel, written] of [[storyRel, storyWritten], [plannerRel, plannerWritten]]) {
    const shown = spawnSync("git", ["show", `HEAD:./${rel.split(path.sep).join("/")}`], { cwd: projectRoot, env: noteGitEnv(), timeout: 15_000 });
    const committedBytes = shown.status === 0 && Buffer.isBuffer(shown.stdout) ? shown.stdout : null;
    const inHead = committedBytes !== null && committedBytes.equals(written);
    let diskBytes = null;
    try { diskBytes = fs.readFileSync(abs(rel)); } catch { diskBytes = null; }
    const onDisk = diskBytes !== null && diskBytes.equals(written);
    if (inHead && onDisk) continue;
    if (rel === plannerRel && committedBytes !== null && diskBytes !== null) {
      const compared = comparePlannerNoteTexts({ written, committed: committedBytes, disk: diskBytes });
      if (compared.same) {
        hookReformatted.push(rel.split(path.sep).join("/"));
        continue;
      }
      changed.push({
        path: rel, committedMatches: inHead, diskMatches: onDisk, changedItems: compared.changedItems,
        failedChecks: compared.failedChecks, frontmatterMatches: compared.frontmatterMatches, diskMatchesHead: compared.diskMatches,
        ...(compared.newOrphanFences.length > 0 ? { orphanFences: compared.newOrphanFences } : {}),
      });
      continue;
    }
    changed.push({ path: rel, committedMatches: inHead, diskMatches: onDisk });
  }
  if (hookReformatted.length > 0) res.hookReformatted = hookReformatted;
  if (changed.length > 0) {
    const itemNames = changed.flatMap((c) => (c.changedItems || []).map((i) => i.item));
    const orphanCount = changed.reduce((n, c) => n + (c.orphanFences || []).length, 0);
    const plannerChecks = changed.flatMap((c) => c.failedChecks || []);
    return Object.assign(fail("restore_changed_by_hook",
      `The restore commit landed, but ${changed.map((c) => c.path).join(" and ")} no longer match what restore wrote ` +
      "(a hook, for example a formatter, changed them" +
      (itemNames.length > 0 ? `; planner-note items changed: ${itemNames.join(", ")}` : "") +
      (orphanCount > 0 ? `; ${orphanCount} planner-note fence(s) now stand outside every item` : "") +
      (plannerChecks.length > 0 ? `; planner-note checks failed: ${plannerChecks.join(", ")}` : "") +
      "). The story may be stale again, or the planner note may have lost text. " +
      "Do not plan from it. Check the files, then run rks_plan_ready.",
      { changedPaths: changed, ...(hookReformatted.length > 0 ? { hookReformatted } : {}) }), { commitOk: true });
  }
  return res;
}
