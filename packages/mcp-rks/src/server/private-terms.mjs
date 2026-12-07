import fs from "fs";
import path from "path";

// Private-terms check for the assembled public copy (backlog.security.publish-refuses-private-terms).
//
// The list file (for rks-public: .rks/private-terms.txt, git-ignored, never published) holds one
// term per line. Blank lines and lines starting with `#` are skipped. A term matches in any letter
// case as a whole word, a path part, a file-name part or part of a joined name (fooTerm, TERMBar);
// a term of several words matches with any separator between them. A line starting with `~` matches
// its text anywhere, including inside a longer word.
//
// Every refusal names only file numbers, line numbers and list line numbers: never a term, a
// matching path or matching text, because results and telemetry are logged.

const refuse = (why, reason) => {
  const err = new Error(`Publish refused: ${why}. Nothing was pushed.`);
  if (reason) err.reason = reason;
  return err;
};

// Package integrity checksums (sha512-..., and the like) are random letters. In package-lock.json
// only the value of each "integrity" key is emptied before matching; a sha-prefixed token
// anywhere else is matched like any other text. Nothing else is skipped.
const INTEGRITY_VALUE = /("integrity"\s*:\s*")[^"\r\n]*(")/g;

// Words split only at separators and digits, joined as " a b c ".
const plainWords = (text) =>
  ` ${(text.toLowerCase().match(/\p{L}+|\p{N}+/gu) || []).join(" ")} `;

// The same, also split inside joined names such as fooBar and FOOBar.
const joinedNameWords = (text) =>
  plainWords(
    text
      .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
  );

/**
 * Read the private list. Throws a `Publish refused` error when the path is bad, or the list is
 * missing, unreadable or names no term. Errors carry no term.
 * @returns {{ value: string, anywhere: boolean, listLine: number }[]}
 */
export function loadPrivateTerms(projectRoot, listPath) {
  if (
    typeof listPath !== "string" ||
    listPath.trim() === "" ||
    path.isAbsolute(listPath) ||
    listPath.split(/[\\/]/).includes("..")
  ) {
    throw refuse("privateTerms must be a path inside the project", "private_terms_unavailable");
  }
  let text;
  try {
    text = fs.readFileSync(path.join(projectRoot, listPath), "utf8");
  } catch (e) {
    throw refuse(
      `the private list could not be read (${e?.code || "read failed"})`,
      "private_terms_unavailable"
    );
  }
  const terms = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/^﻿/, "").trim();
    if (line === "" || line.startsWith("#")) return;
    const anywhere = line.startsWith("~");
    const value = anywhere ? line.slice(1).trim().toLowerCase() : plainWords(line);
    if (value.trim() === "") {
      throw refuse(`the private list has no word on line ${i + 1}`, "private_terms_unavailable");
    }
    terms.push({ value, anywhere, listLine: i + 1 });
  });
  if (terms.length === 0) throw refuse("the private list names no term", "private_terms_unavailable");
  return terms;
}

/** List line numbers of the terms found in one line of text. */
export function findPrivateTerms(text, terms) {
  const lower = text.toLowerCase();
  const plain = plainWords(text);
  const joined = joinedNameWords(text);
  return terms
    .filter((t) => (t.anywhere ? lower.includes(t.value) : plain.includes(t.value) || joined.includes(t.value)))
    .map((t) => t.listLine);
}

/**
 * Check the assembled public copy: every folder name, every file path, every file's text, every
 * link target and the commit message. Throws on any match, on anything that cannot be read, and
 * on any entry that is not a regular file, a folder or a symlink. A symlink is never followed: its
 * target text is checked as a string.
 * Starts no subprocess.
 */
export function scanMirrorForPrivateTerms(tmpDir, terms, { listPath, message = "" } = {}) {
  if (listPath) {
    // lstat, not existsSync: existsSync follows a symlink, so a dangling link at the list path
    // would read as absent. Any entry of any kind at that path is refused.
    let present = false;
    try {
      fs.lstatSync(path.join(tmpDir, listPath));
      present = true;
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") {
        throw refuse(
          `the public copy could not be checked for the private list (${e?.code || "lstat failed"})`,
          "private_terms_unchecked"
        );
      }
    }
    if (present) throw refuse("the private list itself is in the public copy", "private_terms_found");
  }
  const hits = [];
  let fileNumber = 0;
  const check = (text, where) =>
    findPrivateTerms(text, terms).forEach((n) => hits.push(`${where}, list line ${n}`));
  const walk = (rel) => {
    const entries = fs
      .readdirSync(path.join(tmpDir, rel), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        check(entry.name, "a folder name");
        walk(name);
        continue;
      }
      fileNumber += 1;
      const label = `file ${fileNumber}`;
      check(name, `${label} path`);
      const full = path.join(tmpDir, name);
      if (entry.isSymbolicLink()) {
        check(fs.readlinkSync(full), `${label} link target`);
        continue;
      }
      if (!entry.isFile()) {
        // A socket, FIFO or device could block or fail a read: refuse it rather than skip it.
        throw Object.assign(new Error("not a regular file, folder or link"), { code: "not a regular file, folder or link" });
      }
      let body = fs.readFileSync(full, "utf8");
      if (entry.name === "package-lock.json") body = body.replace(INTEGRITY_VALUE, "$1$2");
      body.split(/\r?\n/).forEach((line, i) => check(line, `${label} line ${i + 1}`));
    }
  };
  try {
    walk("");
  } catch (e) {
    throw refuse(
      `a file in the public copy could not be checked (${e?.code || "read failed"})`,
      "private_terms_unchecked"
    );
  }
  String(message ?? "")
    .split(/\r?\n/)
    .forEach((line) => check(line, "the commit message"));
  if (hits.length > 0) {
    const shown = hits.slice(0, 20).join("; ");
    const more = hits.length > 20 ? `; and ${hits.length - 20} more` : "";
    throw refuse(
      `the public copy contains ${hits.length} private term match(es): ${shown}${more}`,
      "private_terms_found"
    );
  }
}
