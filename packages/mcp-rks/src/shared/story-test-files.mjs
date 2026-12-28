// Story testFiles reader (backlog.feat.landing-gate-combined-tree-test). Moved from
// guardrails-audit.mjs so the off-rail review evidence and the landing gate (story-ship.mjs,
// guardrails-audit.mjs gate beta, git-ship.mjs) share one implementation.
import fs from "fs";
import path from "path";
import { parseFrontmatter, resolveNotesDir } from "../dendron.mjs";

const EXISTING_TESTS_HEADING_RE = /^(#{1,6})\s+Existing tests that exercise this code\b/;
const DECLARED_TEST_PATH_RE = /`([^`\s]+\.(?:test|spec)\.(?:mjs|cjs|js|ts|mts|cts))`/g;

const TEST_PATH_TOKEN_RE = /[A-Za-z0-9_.@+\/\\-]+\.(?:test|spec)\.(?:mjs|cjs|js|ts|mts|cts)\b/g;
const LIST_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s/;
const PROCESS_PREFIX = "[process]";

/**
 * The relative test-file paths named in a string, backticked or bare, in order of appearance and
 * de-duplicated (backlog.fix.offrail-review-runs-process-requirement-witnesses). Same extension
 * rule as the declared-tests reader (.test/.spec with mjs/cjs/js/ts/mts/cts). Absolute paths and
 * paths with a ".." segment are excluded. Never throws: [] for a non-string or on any error.
 */
export function extractTestPathsFromText(text) {
  if (typeof text !== "string" || text === "") return [];
  try {
    const out = [];
    for (const m of text.matchAll(TEST_PATH_TOKEN_RE)) {
      const rel = m[0].replace(/\\/g, "/").replace(/^(\.\/)+/, "");
      if (rel === "" || path.isAbsolute(rel) || rel.startsWith("/") || rel.split("/").includes("..")) continue;
      if (!out.includes(rel)) out.push(rel);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * The pre-existing test files a story names as witnesses, present under projectRoot, relative,
 * without ".." (backlog.fix.ship-review-runs-declared-existing-tests,
 * backlog.fix.offrail-review-runs-process-requirement-witnesses). Two sources, in this order:
 *   1. the body section "Existing tests that exercise this code": backticked paths on any line,
 *      and bare paths on list lines;
 *   2. frontmatter testRequirements entries that start with "[process]" (after trimming), in
 *      array order: every test path the entry names.
 * De-duplicated. [] when there is nothing to declare or the note cannot be read or parsed.
 */
export function loadStoryExistingTestFiles(projectRoot, problemId) {
  if (!problemId) return [];
  try {
    const notePath = path.join(resolveNotesDir(projectRoot), `${problemId}.md`);
    if (!fs.existsSync(notePath)) return [];
    const parsed = parseFrontmatter(fs.readFileSync(notePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return [];
    const out = [];
    const keep = (rel) => {
      if (typeof rel !== "string" || rel === "") return;
      if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) return;
      if (!fs.existsSync(path.join(projectRoot, rel))) return;
      if (!out.includes(rel)) out.push(rel);
    };

    const lines = String(parsed.content ?? "").split("\n");
    const start = lines.findIndex((l) => EXISTING_TESTS_HEADING_RE.test(l));
    if (start !== -1) {
      const level = lines[start].match(EXISTING_TESTS_HEADING_RE)[1].length;
      for (let i = start + 1; i < lines.length; i++) {
        const heading = lines[i].match(/^(#{1,6})\s/);
        if (heading && heading[1].length <= level) break;
        if (LIST_LINE_RE.test(lines[i])) {
          for (const rel of extractTestPathsFromText(lines[i])) keep(rel);
        } else {
          for (const m of lines[i].matchAll(DECLARED_TEST_PATH_RE)) keep(m[1]);
        }
      }
    }

    const reqs = parsed.data?.testRequirements;
    if (Array.isArray(reqs)) {
      for (const r of reqs) {
        if (typeof r !== "string" || !r.trim().startsWith(PROCESS_PREFIX)) continue;
        for (const rel of extractTestPathsFromText(r)) keep(rel);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Load testFiles from a story note, as path strings. Null when there is no problemId, no
 * note or no testFiles; read the same way loadStoryTargetFiles reads targetFiles.
 */
export function loadStoryTestFiles(projectRoot, problemId) {
  if (!problemId) return null;
  try {
    const notesDir = resolveNotesDir(projectRoot);
    const notePath = path.join(notesDir, `${problemId}.md`);
    if (!fs.existsSync(notePath)) return null;
    const parsed = parseFrontmatter(fs.readFileSync(notePath, "utf8"));
    const files = parsed?.data?.testFiles;
    if (!Array.isArray(files)) return null;
    return files.filter((f) => typeof f === "string" && f.trim() !== "").map((f) => f.trim());
  } catch {
    return null;
  }
}
