// backlog.feat.system-file-signed-apply-rail: the proposal store and the one gate rule that
// rks_system_file_propose and `routekit system-file apply` both apply (section 5). Nothing here writes a
// user-only system file; the only writes are the proposal and approval records under .rks/state/.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, resolveNotesDir } from "../dendron.mjs";
import { checkGuardClearance } from "./guard-review-store.mjs";
import { CHILD_SECTION_LOCKED, managedBlockChange, normalizeRepoPath, SECTION_LOCK_MESSAGE } from "./guard-surface.mjs";
import { storyChangedSinceArch } from "../workflow/arch-verdict.mjs";
import { isRailServedSystemFile, isUserOnlySystemFile } from "../../../hooks/lib/user-only-system-files.mjs";

export const PROPOSALS_DIR = path.join(".rks", "state", "system-file-proposals");
export const APPROVALS_DIR = path.join(".rks", "state", "system-file-approvals");
export const APPROVAL_NAMESPACE = "routekit-system-file";

// The story id form `routekit guard approve` accepts. Also keeps a story id from naming a directory
// outside the proposal store.
export const STORY_ID_PATTERN = /^backlog\.[A-Za-z0-9._-]+$/;

const GLOB_CHARS = /[*?[]/;

/** SHA-256 hex of the bytes, or "absent" when the file does not exist. */
export function sha256OrAbsent(buf) {
  if (buf === null || buf === undefined) return "absent";
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** The exact bytes the user's security key signs for one file. */
export function approvalMessage({ storyId, relPath, before, after }) {
  return `routekit-system-file v1\nstory ${storyId}\npath ${relPath}\nbefore ${before}\nafter ${after}\n`;
}

/**
 * The file's current bytes, or null when it does not exist. Any other read error throws. The final path component
 * is opened with O_NOFOLLOW, so a link (a dangling link included) is never read through: it throws instead of
 * reading another file or answering absent (backlog.fix.system-file-rail-link-and-temp-hardening).
 */
export function readCurrentBytes(projectRoot, rel) {
  let fd;
  try {
    fd = fs.openSync(path.join(projectRoot, rel), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  try {
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * backlog.fix.system-file-rail-link-and-temp-hardening: the first entry on rel's path, walking down from the project
 * root with lstat alone, that is a symbolic link or of the wrong kind, as { reason, component }: symlink_parent or
 * parent_not_directory for a parent, symlink_target or not_regular_file for the target, target_unreadable when lstat
 * fails with an error other than ENOENT, invalid_path for a path that is not repo-relative. null when every existing
 * parent is a real directory and the target is a regular file or absent. Nothing is followed. Never throws.
 */
export function linkRefusal(projectRoot, rel) {
  const text = String(rel);
  const parts = text.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0 || parts.includes("..") || path.isAbsolute(text)) return { reason: "invalid_path", component: text };
  let current = projectRoot;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const isTarget = i === parts.length - 1;
    const component = path.relative(projectRoot, current);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      return { reason: "target_unreadable", component };
    }
    if (st.isSymbolicLink()) return { reason: isTarget ? "symlink_target" : "symlink_parent", component };
    if (isTarget ? !st.isFile() : !st.isDirectory()) return { reason: isTarget ? "not_regular_file" : "parent_not_directory", component };
  }
  return null;
}

/** The gate-shaped refusal for a linkRefusal result. */
function linkRefusalResult(rel, bad) {
  const what = {
    symlink_parent: "is a symbolic link",
    parent_not_directory: "exists and is not a directory",
    symlink_target: "is a symbolic link",
    not_regular_file: "exists and is not a regular file",
    target_unreadable: "could not be read",
    invalid_path: "is not a repo-relative path",
  }[bad.reason] || "was refused";
  return {
    ok: false,
    reason: bad.reason,
    message: `${rel} refused (${bad.reason}): ${bad.component} ${what}. The rail never reads or records a proposal through a link or for a path that is not a regular file. The user edits it in their own editor.`,
  };
}

/** The record file name for one path: a digest, so no path separator reaches the file system. */
export function recordName(rel) {
  return `${crypto.createHash("sha256").update(rel).digest("hex").slice(0, 32)}.json`;
}

const refuse = (reason, message) => ({ ok: false, reason, message });

/**
 * The gate both the propose tool and apply run, re-derived from the story note and checkGuardClearance on
 * every call. Returns { ok: true, rel, projectKind } or { ok: false, reason, message }. Never throws: a
 * read or clearance error refuses.
 */
export function evaluateSystemFileGate({ projectRoot, storyId, filePath, content }) {
  if (typeof storyId !== "string" || !STORY_ID_PATTERN.test(storyId)) {
    return refuse("invalid_story_id", `The story id must match ${STORY_ID_PATTERN}.`);
  }
  const rel = normalizeRepoPath(filePath);
  if (rel === null || typeof filePath !== "string" || GLOB_CHARS.test(filePath)) {
    return refuse("invalid_path", `${String(filePath)} is not a repo-relative file path.`);
  }
  if (!isUserOnlySystemFile(rel)) {
    return refuse("not_user_only_system_file", `${rel} is not a user-only system file; this rail serves only those.`);
  }
  if (!isRailServedSystemFile(rel)) {
    return refuse(
      "environment_file",
      `${rel} is an environment file. The rail never serves it, because a proposal would copy its content into .rks/state/. The user edits it in their own editor.`
    );
  }
  if (typeof content !== "string") return refuse("invalid_content", "content must be a string.");
  let parsed;
  try {
    parsed = parseFrontmatter(fs.readFileSync(path.join(resolveNotesDir(projectRoot), `${storyId}.md`), "utf8"));
  } catch (err) {
    return refuse("story_note_unreadable", `The story note ${storyId} could not be read: ${err && err.message}`);
  }
  const targets = Array.isArray(parsed?.data?.targetFiles) ? parsed.data.targetFiles : [];
  const inScope = targets.some((t) => {
    const entry = typeof t === "string" ? t : t && typeof t.path === "string" ? t.path : null;
    return typeof entry === "string" && !GLOB_CHARS.test(entry) && normalizeRepoPath(entry) === rel;
  });
  if (!inScope) {
    return refuse("path_not_in_target_files", `${rel} is not an exact entry of ${storyId}'s targetFiles.`);
  }
  let clearance;
  try {
    clearance = checkGuardClearance(projectRoot, storyId);
  } catch (err) {
    return refuse("guard_check_failed", `The guard clearance for ${storyId} could not be read, so ${rel} is refused: ${err && err.message}`);
  }
  const why = clearance && typeof clearance.message === "string" ? ` ${clearance.message}` : "";
  if (clearance?.projectKind === "routekit") {
    const files = Array.isArray(clearance.files) ? clearance.files.map((f) => normalizeRepoPath(f)) : [];
    if (clearance.clear !== true || clearance.reason !== "user_approved" || !files.includes(rel)) {
      return refuse(
        clearance?.reason || "guard_not_cleared",
        `${storyId} is not cleared by the user's routekit guard approve for ${rel} (clearance ${String(clearance?.reason)}).${why}`
      );
    }
    return { ok: true, rel, projectKind: "routekit" };
  }
  if (clearance?.projectKind === "child") {
    if (!CHILD_SECTION_LOCKED.includes(rel)) {
      return refuse(
        "guard_change_in_child",
        `${rel} is owned by rks in a child project; the rail serves only root CLAUDE.md there. The user edits it in their own editor.${why}`
      );
    }
    if (clearance.clear !== true) {
      return refuse(clearance.reason || "guard_not_cleared", `${storyId} is not cleared for ${rel}.${why}`);
    }
    const arch = storyChangedSinceArch(parsed, storyId);
    if (parsed?.data?.arch_verdict !== "approved" || arch.changed !== false || arch.gated !== true || arch.failedClosed) {
      return refuse("story_not_arch_approved", `${storyId} must be ARCH-approved and unchanged since ARCH for the rail to serve ${rel} in a child.`);
    }
    // backlog.fix.system-file-rail-link-and-temp-hardening: the managed-block comparison never runs against a
    // link's destination or a non-regular file.
    const linkBad = linkRefusal(projectRoot, rel);
    if (linkBad !== null) return linkRefusalResult(rel, linkBad);
    let current;
    try {
      const bytes = readCurrentBytes(projectRoot, rel);
      current = bytes === null ? null : bytes.toString("utf8");
    } catch (err) {
      return refuse("target_unreadable", `${rel} could not be read: ${err && err.message}`);
    }
    if (managedBlockChange(current, content) !== null) {
      return refuse("guard_section_locked", SECTION_LOCK_MESSAGE);
    }
    return { ok: true, rel, projectKind: "child" };
  }
  return refuse("unknown_project_kind", `Unknown project kind ${String(clearance?.projectKind)}.`);
}

// backlog.fix.system-file-rail-link-and-temp-hardening: the temp is created exclusively ("wx" refuses any existing
// path, a link included) under a random name, and removed when the write or the rename fails, so a link pre-placed
// at the temp path is never written through and two writers never share a temp.
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx");
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // The write or rename failure is what the caller sees.
      }
    }
  }
}

/**
 * rks_system_file_propose: records { storyId, path, before, after, content } for apply to show and the
 * user to sign. Never writes the target file. Returns { ok: true, proposal } or the gate's refusal.
 */
export function proposeSystemFile({ projectRoot, storyId, filePath, content }) {
  const gate = evaluateSystemFileGate({ projectRoot, storyId, filePath, content });
  if (!gate.ok) return gate;
  // backlog.fix.system-file-rail-link-and-temp-hardening: a linked or non-regular target, or a linked or
  // non-directory parent, is refused before any read, as apply refuses it, so no proposal is recorded for it.
  const linkBad = linkRefusal(projectRoot, gate.rel);
  if (linkBad !== null) return linkRefusalResult(gate.rel, linkBad);
  let current;
  try {
    current = readCurrentBytes(projectRoot, gate.rel);
  } catch (err) {
    return refuse("target_unreadable", `${gate.rel} could not be read: ${err && err.message}`);
  }
  const proposal = {
    storyId,
    path: gate.rel,
    before: sha256OrAbsent(current),
    after: sha256OrAbsent(Buffer.from(content, "utf8")),
    content,
  };
  const file = path.join(projectRoot, PROPOSALS_DIR, storyId, recordName(gate.rel));
  try {
    writeAtomic(file, JSON.stringify(proposal, null, 2) + "\n");
  } catch (err) {
    return refuse("proposal_write_failed", `The proposal for ${gate.rel} could not be recorded: ${err && err.message}`);
  }
  return { ok: true, projectKind: gate.projectKind, proposal: { storyId, path: proposal.path, before: proposal.before, after: proposal.after } };
}

/** The story's pending proposal records, sorted by path. Unparseable records are skipped. */
export function listProposals(projectRoot, storyId) {
  if (typeof storyId !== "string" || !STORY_ID_PATTERN.test(storyId)) return [];
  const dir = path.join(projectRoot, PROPOSALS_DIR, storyId);
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (rec && typeof rec.path === "string" && typeof rec.content === "string") out.push(rec);
    } catch {
      // skipped: an unparseable record is never shown or signed
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Records a verified approval. Counts only through its signature, never through its location. */
export function recordApproval(projectRoot, { storyId, path: rel, before, after, signature }) {
  const file = path.join(projectRoot, APPROVALS_DIR, storyId, recordName(rel));
  writeAtomic(file, JSON.stringify({ storyId, path: rel, before, after, signature }, null, 2) + "\n");
}
