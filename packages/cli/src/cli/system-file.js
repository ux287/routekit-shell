// backlog.feat.system-file-signed-apply-rail: `routekit system-file apply <storyId>`, run by the user.
// Nothing runs at import: every read, the trust anchor load and the signer happen inside runSystemFileApply.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  approvalMessage,
  APPROVAL_NAMESPACE,
  evaluateSystemFileGate,
  listProposals,
  readCurrentBytes,
  recordApproval,
  sha256OrAbsent,
} from "../../../mcp-rks/src/shared/system-file-proposals.mjs";
import { loadTrustAnchorKeys, verifyApprovalSignature } from "../../../mcp-rks/src/shared/guard-approval-verify.mjs";
import { findIncompleteRuns } from "../../../mcp-rks/src/workflow/exec-state.mjs";

// Same pattern as the dependency's `routekit guard approve`.
export const STORY_ID = /^backlog\.[A-Za-z0-9._-]+$/;
export const USAGE = "Usage: routekit system-file apply <storyId> [--key=<your security key file>]";

/** The exact refusal when the working directory is not an rks project root. */
export function notProjectRootMessage(cwd, storyId) {
  return `routekit system-file apply: ${cwd} is not an rks project root (no .rks/project.json). Run it from the root of the project that holds ${storyId}.`;
}

const EDITOR_ROUTE = "Nothing was written. You may edit the file directly in your own editor.";

/**
 * PO amendment of 2026-12-29: the first parent directory of rel, walking down from the project root, that
 * is a symbolic link, is not a directory, could not be read or leaves the root, as { reason, component },
 * or null when every existing parent is a real directory. A missing parent is not refused here: apply
 * creates it one level at a time and checks every level again just before the write, so a write never
 * goes through a linked parent (for example .claude linked into another repository).
 */
export function parentRefusal(root, rel) {
  const parts = path.dirname(rel).split("/").filter((p) => p !== "" && p !== ".");
  if (path.isAbsolute(rel) || parts.includes("..")) return { reason: "parent_outside_root", component: path.dirname(rel) };
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      return { reason: "parent_unreadable", component: path.relative(root, dir) };
    }
    if (st.isSymbolicLink()) return { reason: "symlink_parent", component: path.relative(root, dir) };
    if (!st.isDirectory()) return { reason: "parent_not_directory", component: path.relative(root, dir) };
  }
  return null;
}

/** The refusal line for a parentRefusal result. */
export function parentRefusalMessage(rel, bad) {
  const what = {
    symlink_parent: "is a symbolic link",
    parent_not_directory: "exists and is not a directory",
    parent_unreadable: "could not be read",
    parent_outside_root: "is outside the project root",
  }[bad.reason] || "was refused";
  return `routekit system-file apply: ${rel} refused (${bad.reason}): its parent ${bad.component} ${what}. Apply never writes through a linked or non-directory parent.`;
}

/** [storyId, keyFile] from the raw argument list, or null when it is not exactly the accepted form. */
function parseApplyArgs(args) {
  if (!Array.isArray(args) || args[0] !== "system-file" || args[1] !== "apply") return null;
  let storyId = null;
  let keyFile = null;
  for (const arg of args.slice(2)) {
    if (typeof arg !== "string") return null;
    if (arg.startsWith("--key=") && keyFile === null && arg.length > "--key=".length) {
      keyFile = arg.slice("--key=".length);
    } else if (!arg.startsWith("-") && storyId === null && STORY_ID.test(arg)) {
      storyId = arg;
    } else {
      return null;
    }
  }
  return storyId === null ? null : { storyId, keyFile };
}

/** Current against proposed, trimmed to the changed middle: --- / +++ header, then - and + lines. */
export function renderDiff(rel, beforeText, afterText) {
  const a = beforeText === null ? [] : beforeText.split("\n");
  const b = afterText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const lines = [`--- ${beforeText === null ? "/dev/null" : `a/${rel}`}`, `+++ b/${rel}`, `@@ line ${start + 1} @@`];
  for (const l of a.slice(start, endA)) lines.push(`-${l}`);
  for (const l of b.slice(start, endB)) lines.push(`+${l}`);
  return lines.join("\n") + "\n";
}

/** Production signer: ssh-keygen -Y sign -n routekit-system-file; the key asks for a touch. */
function sshKeygenSign({ keyFile, message }) {
  if (typeof keyFile !== "string" || !keyFile) throw new Error("pass --key=<your security key file>");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routekit-system-file-"));
  try {
    const msgFile = path.join(dir, "message");
    fs.writeFileSync(msgFile, message);
    const res = spawnSync("ssh-keygen", ["-Y", "sign", "-n", APPROVAL_NAMESPACE, "-f", keyFile, msgFile], { stdio: "inherit", timeout: 120000 });
    if (res.status !== 0) throw new Error(`ssh-keygen exited ${res.status}`);
    return fs.readFileSync(`${msgFile}.sig`, "utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Shows each proposed diff, signs it with the enrolled security key, verifies the signature against the
 * trust anchor, and only then writes the bytes. Writes nothing unless every proposal's signature verifies.
 * The only options are args, cwd, sign and out. Returns { exitCode }.
 */
export async function runSystemFileApply({ args = [], cwd = process.cwd(), sign = sshKeygenSign, out = process.stdout } = {}) {
  const say = (text) => out.write(text.endsWith("\n") ? text : `${text}\n`);
  const parsedArgs = parseApplyArgs(args);
  if (parsedArgs === null) {
    say(USAGE);
    return { exitCode: 2 };
  }
  const { storyId, keyFile } = parsedArgs;
  const root = path.resolve(cwd);
  let isRoot = false;
  try {
    isRoot = fs.statSync(path.join(root, ".rks", "project.json")).isFile();
  } catch {
    isRoot = false;
  }
  if (!isRoot) {
    say(notProjectRootMessage(root, storyId));
    return { exitCode: 1 };
  }
  say(`project ${root}`);

  const proposals = listProposals(root, storyId);
  if (proposals.length === 0) {
    say(`routekit system-file apply: no pending proposals for ${storyId}. A Governor records one with rks_system_file_propose.`);
    return { exitCode: 1 };
  }

  let anchorKeys;
  try {
    anchorKeys = loadTrustAnchorKeys(APPROVAL_NAMESPACE);
  } catch (err) {
    const reason = err && err.reason ? err.reason : "anchor_unreadable";
    say(`routekit system-file apply: the trust anchor gives no key for ${APPROVAL_NAMESPACE} (${reason}): ${err && err.message}`);
    say(EDITOR_ROUTE);
    return { exitCode: 1 };
  }

  let incomplete;
  try {
    incomplete = findIncompleteRuns(root);
  } catch (err) {
    say(`routekit system-file apply: the exec run state could not be read: ${err && err.message}`);
    return { exitCode: 1 };
  }
  if (Array.isArray(incomplete) && incomplete.length > 0) {
    say(`routekit system-file apply: an exec run is incomplete (${incomplete.map((r) => r.runId).join(", ")}). Finish or abort it first.`);
    return { exitCode: 1 };
  }

  // Every gate and digest check, for every proposal, before any diff or signer prompt.
  const checked = [];
  for (const rec of proposals) {
    const gate = evaluateSystemFileGate({ projectRoot: root, storyId, filePath: rec.path, content: rec.content });
    if (!gate.ok) {
      say(`routekit system-file apply: ${rec.path} refused (${gate.reason}): ${gate.message}`);
      return { exitCode: 1 };
    }
    // PO amendment of 2026-12-29: a parent directory that is a symbolic link or not a directory is refused
    // before any read, diff or signer prompt, like a linked target below: a write through it would land
    // outside the signed path.
    const parentBad = parentRefusal(root, gate.rel);
    if (parentBad !== null) {
      say(parentRefusalMessage(gate.rel, parentBad));
      say(EDITOR_ROUTE);
      return { exitCode: 1 };
    }
    // Symlinks and non-regular targets are refused before any read, diff or signer prompt: the rename
    // below would replace a link, and a write through one would land outside the signed path.
    let targetStat = null;
    try {
      targetStat = fs.lstatSync(path.join(root, gate.rel));
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        say(`routekit system-file apply: ${gate.rel} could not be read: ${err && err.message}`);
        return { exitCode: 1 };
      }
    }
    if (targetStat !== null && targetStat.isSymbolicLink()) {
      say(`routekit system-file apply: ${gate.rel} refused (symlink_target): the target is a symbolic link. Apply neither replaces a link nor writes through one.`);
      say(EDITOR_ROUTE);
      return { exitCode: 1 };
    }
    if (targetStat !== null && !targetStat.isFile()) {
      say(`routekit system-file apply: ${gate.rel} refused (not_regular_file): the target exists and is not a regular file.`);
      say(EDITOR_ROUTE);
      return { exitCode: 1 };
    }
    let current;
    try {
      current = readCurrentBytes(root, gate.rel);
    } catch (err) {
      say(`routekit system-file apply: ${gate.rel} could not be read: ${err && err.message}`);
      return { exitCode: 1 };
    }
    const before = sha256OrAbsent(current);
    const after = sha256OrAbsent(Buffer.from(rec.content, "utf8"));
    if (before !== rec.before || after !== rec.after) {
      say(`routekit system-file apply: the proposal for ${gate.rel} is stale (the file or the proposed content changed since it was recorded). Record it again with rks_system_file_propose.`);
      return { exitCode: 1 };
    }
    checked.push({ rel: gate.rel, content: rec.content, current, before, after, mode: targetStat === null ? null : targetStat.mode & 0o777 });
  }

  for (const item of checked) {
    say(renderDiff(item.rel, item.current === null ? null : item.current.toString("utf8"), item.content));
  }

  const verified = [];
  for (const item of checked) {
    const message = approvalMessage({ storyId, relPath: item.rel, before: item.before, after: item.after });
    say(`Sign the change to ${item.rel} with your security key. Your signature is the approval for that file; a chat "ship it" approves no protected file.`);
    let armored;
    try {
      armored = await sign({ keyFile, message });
    } catch (err) {
      say(`routekit system-file apply: signing ${item.rel} failed: ${err && err.message}`);
      say(EDITOR_ROUTE);
      return { exitCode: 1 };
    }
    let ok = false;
    try {
      ok = typeof armored === "string" && (await verifyApprovalSignature({ message, armored, anchorKeys, namespace: APPROVAL_NAMESPACE })) === true;
    } catch {
      ok = false;
    }
    if (!ok) {
      say(`routekit system-file apply: the signature for ${item.rel} does not verify for ${APPROVAL_NAMESPACE} against the trust anchor.`);
      say(EDITOR_ROUTE);
      return { exitCode: 1 };
    }
    verified.push({ ...item, signature: armored });
  }

  for (let index = 0; index < verified.length; index++) {
    const item = verified[index];
    const done = verified.slice(0, index).map((v) => v.rel);
    const left = verified.slice(index + 1).map((v) => v.rel);
    // backlog.fix.system-file-rail-link-and-temp-hardening: a failure names both sides of the sequence. The files
    // already applied keep their bytes and their approval (each was written only after its own signature verified);
    // the files after this one are not written.
    const notWritten = `${done.length > 0 ? ` Already applied and approved: ${done.join(", ")}.` : ""}${left.length > 0 ? ` Not written: ${left.join(", ")}.` : ""}`;
    const target = path.join(root, item.rel);
    // PO amendment of 2026-12-29: missing parents are created one level at a time, never recursively
    // through whatever is there. The walk stops at a level that is a link or not a directory, and every
    // level is checked again just before the open, so a parent that became a link or a file since the
    // checks above is refused, not written through.
    let parentBad = null;
    try {
      let dir = root;
      for (const part of path.dirname(item.rel).split("/").filter((p) => p !== "" && p !== ".")) {
        if (part === "..") break;
        dir = path.join(dir, part);
        const st = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (st === undefined) fs.mkdirSync(dir);
        else if (st.isSymbolicLink() || !st.isDirectory()) break;
      }
      parentBad = parentRefusal(root, item.rel);
    } catch (err) {
      say(`routekit system-file apply: the parent directory of ${item.rel} could not be created: ${err && err.message}.${notWritten}`);
      return { exitCode: 1 };
    }
    if (parentBad !== null) {
      say(`${parentRefusalMessage(item.rel, parentBad)}${notWritten}`);
      return { exitCode: 1 };
    }
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    // created turns true only once this run's exclusive open has succeeded. An open that fails (EEXIST
    // included, where the path is a file or link this run did not make) leaves that path untouched.
    let created = false;
    // backlog.fix.system-file-rail-link-and-temp-hardening: the device and inode of the file this run's exclusive
    // open created; the read-back counts the target only when it is that same file.
    let written = null;
    try {
      // Created exclusively ("wx" refuses any existing path, a link included) and given the target's
      // existing permission bits, so the rename keeps the file's mode and never replaces a link.
      const fd = fs.openSync(tmp, "wx", item.mode === null ? 0o666 : item.mode);
      created = true;
      try {
        written = fs.fstatSync(fd);
        fs.writeFileSync(fd, item.content);
        if (item.mode !== null) fs.fchmodSync(fd, item.mode);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const now = fs.lstatSync(target, { throwIfNoEntry: false });
      if (now && !now.isFile()) throw new Error("the target is no longer a regular file");
      fs.renameSync(tmp, target);
      created = false;
    } catch (err) {
      if (created) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // The write failure below is what is reported.
        }
      }
      say(`routekit system-file apply: ${item.rel} could not be written: ${err && err.message}.${notWritten}`);
      return { exitCode: 1 };
    }
    // backlog.fix.system-file-rail-link-and-temp-hardening: read back without following a link, and only from the
    // very file this run created. A target replaced after the rename, by a link or by another file, holds no signed
    // bytes for this run, whatever it contains.
    let landed = null;
    let readFd = null;
    try {
      readFd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fs.fstatSync(readFd);
      if (st.isFile() && written !== null && st.ino === written.ino && st.dev === written.dev) {
        landed = sha256OrAbsent(fs.readFileSync(readFd));
      }
    } catch {
      landed = null;
    } finally {
      if (readFd !== null) {
        try {
          fs.closeSync(readFd);
        } catch {
          // The read-back result above is what counts.
        }
      }
    }
    if (landed !== item.after) {
      say(`routekit system-file apply: ${item.rel} was written but does not hold the signed bytes when read back (written_unrecorded). No approval was recorded for it and it is not approved. Check it in your own editor.${notWritten}`);
      return { exitCode: 1 };
    }
    recordApproval(root, { storyId, path: item.rel, before: item.before, after: item.after, signature: item.signature });
    say(`Applied ${item.rel}. Your signature is the approval for that file. Nothing was committed.`);
    // Decision D, printed per file after the verified write (AC14).
    say(`Your signature approves exactly this after content of ${item.rel} (sha256 ${item.after}); no chat "ship it" is needed for ${item.rel}.`);
    say(`Every other protected file in this story's diff still needs its own signed approval through routekit ship approve; a chat "ship it" is not the approval for any protected file.`);
  }
  return { exitCode: 0 };
}
