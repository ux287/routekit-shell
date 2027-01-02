/**
 * backlog.fix.named-path-commits-verify-what-landed
 *
 * A named-path commit (git commit --only -- <paths>, or git commit -- <paths>) is not limited to
 * those paths once a repository pre-commit hook runs: git runs the hook against the temporary index
 * it built for the commit, reads that index back after the hook, and builds the tree from it, so a
 * path the hook stages lands too. A post-commit hook can add further commits on top.
 *
 * Repository hooks keep running (they can be the owner's own checks, such as a gitleaks scan). The
 * caller records HEAD before its commit, reads back what landed with verifyCommitLanded, and on any
 * path it did not name, or any commit it did not make, puts the branch back with restoreBranchTo.
 *
 * Every field reported is read from git. Nothing here throws.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

/** Default git runner: (projectRoot, args) => { status, stdout, stderr, error? }. */
export function runLandedGit(projectRoot, args) {
  const r = spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
  return {
    status: r.status,
    stdout: (r.stdout || "").toString(),
    stderr: (r.stderr || "").toString(),
    ...(r.error ? { error: r.error.message || String(r.error) } : {}),
  };
}

function readGit(git, projectRoot, args) {
  let r;
  try {
    r = git(projectRoot, args);
  } catch (e) {
    return { ok: false, out: null, error: e?.message || String(e) };
  }
  if (r?.status !== 0) {
    const observed = (r?.stderr || "").trim() || r?.error || "";
    return { ok: false, out: null, error: observed || `git ${args[0]} exited with status ${r?.status}` };
  }
  return { ok: true, out: String(r.stdout || ""), error: null };
}

const splitZ = (out) => String(out || "").split("\0").map((f) => f.trim()).filter(Boolean);

function toRepoPath(projectRoot, prefix, p) {
  const raw = path.isAbsolute(p) ? path.relative(projectRoot, p) : p;
  const rel = String(raw).replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  return path.posix.normalize(`${prefix}${rel}`);
}

/**
 * Read back what a named-path commit landed.
 *
 * @param {object} args
 * @param {string} args.projectRoot - cwd of every git call
 * @param {string|null} args.headBefore - full HEAD id recorded before the commit
 * @param {string[]} args.intendedPaths - the paths the commit named, relative to projectRoot or absolute
 * @param {Function} [args.git] - (projectRoot, args) => { status, stdout, stderr, error? }
 * @returns {{ ok: boolean, reason: string|null, error: string|null, headBefore: string|null,
 *   headAfter: string|null, parent: string|null, intendedPaths: string[],
 *   landedPaths: string[]|null, extraPaths: string[]|null }}
 */
export function verifyCommitLanded({ projectRoot, headBefore, intendedPaths, git = runLandedGit }) {
  const seen = { headBefore: headBefore || null, headAfter: null, parent: null, intendedPaths: [], landedPaths: null, extraPaths: null };
  const refuse = (reason, error) => ({ ok: false, reason, error, ...seen });
  if (typeof headBefore !== "string" || !headBefore.trim()) {
    return refuse("head_before_unknown", "HEAD was not recorded before the commit, so what it landed cannot be checked");
  }
  const prefixRead = readGit(git, projectRoot, ["rev-parse", "--show-prefix"]);
  if (!prefixRead.ok) return refuse("landed_unreadable", prefixRead.error);
  const prefix = prefixRead.out.trim();
  const named = (Array.isArray(intendedPaths) ? intendedPaths : []).filter((p) => typeof p === "string" && p.length > 0);
  seen.intendedPaths = [...new Set(named.map((p) => toRepoPath(projectRoot, prefix, p)))].sort();
  const headRead = readGit(git, projectRoot, ["rev-parse", "HEAD"]);
  if (!headRead.ok) return refuse("landed_unreadable", headRead.error);
  seen.headAfter = headRead.out.trim() || null;
  if (!seen.headAfter || seen.headAfter === headBefore) {
    return refuse("head_did_not_move", "the commit exited 0 but HEAD did not move");
  }
  const parentRead = readGit(git, projectRoot, ["rev-parse", `${seen.headAfter}^`]);
  if (!parentRead.ok) return refuse("landed_unreadable", parentRead.error);
  seen.parent = parentRead.out.trim() || null;
  const landedRead = readGit(git, projectRoot, ["diff", "--no-renames", "--name-only", "-z", headBefore, seen.headAfter]);
  if (!landedRead.ok) return refuse("landed_unreadable", landedRead.error);
  const intendedSet = new Set(seen.intendedPaths);
  seen.landedPaths = [...new Set(splitZ(landedRead.out))].sort();
  seen.extraPaths = seen.landedPaths.filter((p) => !intendedSet.has(p));
  if (seen.parent !== headBefore) {
    return refuse("landed_extra_commits", `HEAD's parent is ${seen.parent || "(unknown)"}, not the recorded HEAD ${headBefore}: another commit landed on top of the one made`);
  }
  if (seen.extraPaths.length > 0) {
    return refuse("landed_extra_paths", `the commit landed path(s) it did not name: ${seen.extraPaths.join(", ")}`);
  }
  return { ok: true, reason: null, error: null, ...seen };
}

/**
 * Undo a commit verifyCommitLanded refused. Runs only when HEAD is observed on `branch`.
 * `git reset --soft <headBefore>` moves the branch and touches no file; `git reset -q <headBefore> -- <paths>`
 * returns the listed paths' index entries to headBefore. No worktree file is touched. `paths` are repo-root
 * paths (verifyCommitLanded's landedPaths and intendedPaths). restored is true only when HEAD reads back
 * as headBefore and no listed path still differs from headBefore in the index.
 *
 * @returns {{ restored: boolean, restoreError: string|null, observedBranch: string|null,
 *   observedHead: string|null, resetTo: string|null }}
 */
export function restoreBranchTo({ projectRoot, headBefore, branch, paths, git = runLandedGit }) {
  const out = { restored: false, restoreError: null, observedBranch: null, observedHead: null, resetTo: headBefore || null };
  if (typeof headBefore !== "string" || !headBefore.trim()) {
    return { ...out, restoreError: "HEAD was not recorded before the commit; nothing was reset" };
  }
  const branchRead = readGit(git, projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branchRead.ok) return { ...out, restoreError: `the current branch could not be read (${branchRead.error}); nothing was reset` };
  out.observedBranch = branchRead.out.trim() || null;
  if (!branch || out.observedBranch !== branch) {
    return { ...out, restoreError: `HEAD is on ${out.observedBranch || "(unknown)"}, not ${branch || "(none)"}; nothing was reset` };
  }
  const soft = readGit(git, projectRoot, ["reset", "--soft", headBefore]);
  if (!soft.ok) return { ...out, restoreError: `git reset --soft ${headBefore} failed (${soft.error}); nothing was reset` };
  let restoreError = null;
  const list = [...new Set((Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p.length > 0))];
  if (list.length > 0) {
    const specs = list.map((p) => `:(top,literal)${p}`);
    // The exit status of a path reset is not the evidence; the index read back below is.
    const unstage = readGit(git, projectRoot, ["reset", "-q", headBefore, "--", ...specs]);
    const residueRead = readGit(git, projectRoot, ["diff", "--no-renames", "--cached", "--name-only", "-z", headBefore, "--", ...specs]);
    if (!residueRead.ok) {
      restoreError = `the index could not be read back after the reset (${residueRead.error})`;
    } else {
      const residue = splitZ(residueRead.out);
      if (residue.length > 0) {
        restoreError = `path(s) still staged with the refused commit's content: ${residue.join(", ")}${unstage.ok ? "" : ` (git reset reported: ${unstage.error})`}`;
      }
    }
  }
  const headRead = readGit(git, projectRoot, ["rev-parse", "HEAD"]);
  if (headRead.ok) out.observedHead = headRead.out.trim() || null;
  else restoreError = restoreError || `HEAD could not be read after the reset (${headRead.error})`;
  const restored = !restoreError && out.observedHead === headBefore;
  if (!restoreError && !restored) restoreError = `HEAD is ${out.observedHead || "(unknown)"} after the reset, not ${headBefore}`;
  return { ...out, restored, restoreError };
}
