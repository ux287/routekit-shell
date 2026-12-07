/**
 * Witness for backlog.fix.build-decompose-branch-check-before-po (AC1).
 *
 * Carried over from the AC1 block QA authored for the split original
 * backlog.fix.decompose-return-contract-gaps, amended for ARCH's Item 10
 * finding (branch: null means "not reported"). Confirmed by QA (child review).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// Text from the line equal to `heading` up to the next line starting with "## " (null when absent).
function section(src, heading) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

// Sentences of `text`, with hard line wraps joined first.
const sentences = (text) => text.replace(/\s*\n\s*/g, " ").split(/\.\s+/);

const DECOMPOSE_ROUTES = [
  ["CLAUDE.md", "## On Governor return"],
  [".claude/skills/build/SKILL.md", "## On Return"],
  [".claude/skills/pipeline/SKILL.md", "## On Return"],
];

// The Build `decompose` sub-bullet inside `sec`: the indented "- Build `decompose`" line
// directly under the top-level bullet that routes a `decompose` return (null when absent).
function buildDecomposeBullet(sec) {
  if (sec === null) return null;
  const lines = sec.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (
      /^\s+- Build `decompose`/.test(lines[i]) &&
      /^- .*`decompose`/.test(lines[i - 1])
    ) {
      return lines[i];
    }
  }
  return null;
}

const bulletOf = (file, heading) => buildDecomposeBullet(section(read(file), heading));

// backlog.fix.build-decompose-branch-check-fallback-wording: the top-level `decompose` bullet
// directly above the Build `decompose` sub-bullet in `sec` (null when absent).
function parentDecomposeBullet(sec) {
  if (sec === null) return null;
  const lines = sec.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (/^\s+- Build `decompose`/.test(lines[i]) && /^- .*`decompose`/.test(lines[i - 1])) {
      return lines[i - 1];
    }
  }
  return null;
}

const parentOf = (file, heading) => parentDecomposeBullet(section(read(file), heading));

// The first sentence of the Build `decompose` sub-bullet in `file` that satisfies `pick` (undefined when absent).
const sentenceOf = (file, heading, pick) => {
  const bullet = bulletOf(file, heading);
  return bullet === null ? undefined : sentences(bullet).find(pick);
};

describe("Build decompose fallback clauses and parent-bullet precondition", () => {
  it("the Build decompose sub-bullet is byte-identical in all three route files", () => {
    const bullets = DECOMPOSE_ROUTES.map(([file, heading]) => bulletOf(file, heading));
    expect(bullets).toHaveLength(3);
    expect(bullets.filter((b) => b === null)).toEqual([]);
    expect(new Set(bullets).size).toBe(1);
  });

  it("each missing-baseBranch sentence withholds PO, tells the user the current branch and that the base branch could not be confirmed, then waits", () => {
    expect(DECOMPOSE_ROUTES).toHaveLength(3);
    const missing = DECOMPOSE_ROUTES.filter(([file, heading]) => {
      const bullet = bulletOf(file, heading);
      const s = sentenceOf(file, heading, (x) => /\bno `baseBranch`/.test(x));
      if (bullet === null || s === undefined) return true;
      return !(
        /do not launch PO/.test(s) &&
        /tell the user/i.test(s) &&
        /current branch/i.test(s) &&
        /base branch could not be confirmed/i.test(s) &&
        /\bwait/i.test(s) &&
        /not a dead route/.test(bullet)
      );
    });
    expect(missing.map(([file]) => file)).toEqual([]);
  });

  it("each detached-HEAD clause withholds PO, says the branch could not be determined and waits", () => {
    expect(DECOMPOSE_ROUTES).toHaveLength(3);
    const missing = DECOMPOSE_ROUTES.filter(([file, heading]) => {
      const s = sentenceOf(file, heading, (x) => x.includes("detached HEAD"));
      if (s === undefined) return true;
      return !(
        s.includes("prints nothing") &&
        /do not launch PO/.test(s) &&
        /could not be determined/i.test(s) &&
        /\bwait/i.test(s)
      );
    });
    expect(missing.map(([file]) => file)).toEqual([]);
  });

  it("each command-error clause withholds PO, says the branch could not be determined and waits", () => {
    expect(DECOMPOSE_ROUTES).toHaveLength(3);
    const missing = DECOMPOSE_ROUTES.filter(([file, heading]) => {
      const s = sentenceOf(file, heading, (x) => x.includes("the command errors"));
      if (s === undefined) return true;
      return !(/do not launch PO/.test(s) && /could not be determined/i.test(s) && /\bwait/i.test(s));
    });
    expect(missing.map(([file]) => file)).toEqual([]);
  });

  it("each parent decompose bullet names the branch check as a precondition of launching PO for a Build return and still says not to wait", () => {
    const parents = DECOMPOSE_ROUTES.map(([file, heading]) => [file, parentOf(file, heading)]);
    expect(parents).toHaveLength(3);
    expect(parents.filter(([, p]) => p === null).map(([file]) => file)).toEqual([]);
    const lacking = parents.filter(
      ([, p]) =>
        !(
          /precondition/i.test(p) &&
          /branch check/i.test(p) &&
          /\bPO\b/.test(p) &&
          /\bBuild\b/.test(p) &&
          /do not wait/i.test(p)
        ),
    );
    expect(lacking.map(([file]) => file)).toEqual([]);
  });

  it("the CLAUDE.md and build SKILL.md parent bullets no longer claim the same route as Build failed with story_amendment_required", () => {
    const claude = parentOf("CLAUDE.md", "## On Governor return");
    const build = parentOf(".claude/skills/build/SKILL.md", "## On Return");
    expect(typeof claude).toBe("string");
    expect(typeof build).toBe("string");
    expect(claude).not.toMatch(/same route/i);
    expect(claude).not.toMatch(/\bmatches\b[^.]*story_amendment_required/i);
    expect(build).not.toMatch(/same route/i);
    expect(build).not.toMatch(/\bmatches\b[^.]*story_amendment_required/i);
  });

  it("the build SKILL.md parent bullet no longer calls itself the route in full", () => {
    const build = parentOf(".claude/skills/build/SKILL.md", "## On Return");
    expect(typeof build).toBe("string");
    expect(build).not.toMatch(/in full/i);
  });
});

describe("Build decompose route checks branch state before launching PO (AC1)", () => {
  it("each Dispatcher Build-decompose route has a baseBranch sentence that waits instead of launching PO", () => {
    const missing = DECOMPOSE_ROUTES.filter(([file, heading]) => {
      const bullet = bulletOf(file, heading);
      if (bullet === null) return true;
      const baseSentences = sentences(bullet).filter((s) => s.includes("baseBranch"));
      const waits = baseSentences.some(
        (s) => /\bPO\b/.test(s) && /\bwait/i.test(s) && /\b(not|never|no)\b/i.test(s),
      );
      const launchesOnlyWhenEqual = baseSentences.some((s) =>
        /launch PO only when that branch equals the returned `artifacts\.baseBranch`/i.test(s),
      );
      const namesBranch = baseSentences.some((s) => /tell the user which branch/i.test(s));
      return !(waits && launchesOnlyWhenEqual && namesBranch);
    });
    expect(missing.map(([file]) => file)).toEqual([]);
  });

  it("each Dispatcher Build-decompose route observes the current branch with git branch --show-current", () => {
    const missing = DECOMPOSE_ROUTES.filter(([file, heading]) => {
      const bullet = bulletOf(file, heading);
      return bullet === null || !bullet.includes("git branch --show-current");
    });
    expect(missing.map(([file]) => file)).toEqual([]);
  });

  it("each Dispatcher Build-decompose route says branch: null means not reported", () => {
    const missing = DECOMPOSE_ROUTES.filter(([file, heading]) => {
      const bullet = bulletOf(file, heading);
      if (bullet === null) return true;
      return !sentences(bullet).some((s) => s.includes("branch: null") && /not reported/i.test(s));
    });
    expect(missing.map(([file]) => file)).toEqual([]);
  });
});
