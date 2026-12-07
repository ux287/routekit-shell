// Story testFiles reader (backlog.feat.landing-gate-combined-tree-test). Moved from
// guardrails-audit.mjs so the off-rail review evidence and the landing gate (story-ship.mjs,
// guardrails-audit.mjs gate beta, git-ship.mjs) share one implementation.
import fs from "fs";
import path from "path";
import { parseFrontmatter, resolveNotesDir } from "../dendron.mjs";

const EXISTING_TESTS_HEADING_RE = /^(#{1,6})\s+Existing tests that exercise this code\b/;
const DECLARED_TEST_PATH_RE = /`([^`\s]+\.(?:test|spec)\.(?:mjs|cjs|js|ts|mts|cts))`/g;

/**
 * The pre-existing test files a story declares under its "Existing tests that exercise this
 * code" section (backlog.fix.ship-review-runs-declared-existing-tests): backticked test paths,
 * relative, without "..", present under projectRoot. [] when there is nothing to declare.
 */
export function loadStoryExistingTestFiles(projectRoot, problemId) {
  if (!problemId) return [];
  try {
    const notePath = path.join(resolveNotesDir(projectRoot), `${problemId}.md`);
    if (!fs.existsSync(notePath)) return [];
    const body = parseFrontmatter(fs.readFileSync(notePath, "utf8"))?.content ?? "";
    const lines = body.split("\n");
    const start = lines.findIndex((l) => EXISTING_TESTS_HEADING_RE.test(l));
    if (start === -1) return [];
    const level = lines[start].match(EXISTING_TESTS_HEADING_RE)[1].length;
    const out = [];
    for (let i = start + 1; i < lines.length; i++) {
      const heading = lines[i].match(/^(#{1,6})\s/);
      if (heading && heading[1].length <= level) break;
      for (const m of lines[i].matchAll(DECLARED_TEST_PATH_RE)) {
        const rel = m[1];
        if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) continue;
        if (!fs.existsSync(path.join(projectRoot, rel))) continue;
        if (!out.includes(rel)) out.push(rel);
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
