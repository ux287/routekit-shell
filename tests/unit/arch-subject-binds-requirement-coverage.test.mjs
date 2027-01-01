/**
 * backlog.fix.arch-subject-binds-requirement-coverage
 *
 * requirementCoverage is hashed into every ARCH subject digest form whenever it is not
 * undefined or null, the rule preCommands already follows. A note without it digests exactly
 * as before; a post-ARCH edit to it moves every digest, so every staleness check refuses it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";
import {
  ARCH_SUBJECT_VERSION,
  TOOL_DESCRIPTION,
  noteSubjectDigest,
  noteV1SubjectDigest,
  noteLegacySubjectDigest,
  notePreCarveOutSubjectDigest,
  storyChangedSinceArch,
  storyChangedSinceArchAtShip,
  computeArchVerdict,
  findingKey,
} from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";
import { classifyStoryGate } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN_PATH = join(REPO_ROOT, "tests/integration/fixtures/mcp-surface.golden.json");

// Same fixture as tests/unit/precommands-arch-digest-binding.test.mjs, so the pinned
// pre-story digests below are the ones that file already pins.
const STORY = "backlog.fix.digest-fixture";
const NOTE = `---\nid: "${STORY}"\ntitle: "fixture"\nphase: "ready"\ntargetFiles:\n  - path: "src/a.mjs"\n    op: "edit"\n    desc: "edit a"\ntestRequirements:\n  - "first requirement"\n  - "second requirement"\n---\n\n## Problem\n\nSome problem text.\n\n## Solution\n\nSome solution  text.\n`;
const FIXTURE = parseFrontmatter(NOTE);

const PINNED = {
  current: "25294dc64c4d9c7002018e8b51ed557f",
  v1: "0ae4aa724ffb24abcc783467cedc1ad6",
  legacy: "1896287cb70edba2b06d4e628f951234",
  preCarveOut: "0ae4aa724ffb24abcc783467cedc1ad6",
};

const MAPPERS = {
  current: noteSubjectDigest,
  v1: noteV1SubjectDigest,
  legacy: noteLegacySubjectDigest,
  preCarveOut: notePreCarveOutSubjectDigest,
};
const KEYS = Object.keys(MAPPERS);
const digestsOf = (parsed) => Object.fromEntries(KEYS.map((k) => [k, MAPPERS[k](parsed)]));
const withData = (extra) => ({ ...FIXTURE, data: { ...FIXTURE.data, ...extra } });
const withCov = (value) => withData({ requirementCoverage: value });

const COVERAGE = [
  { index: 0, testFile: "tests/unit/a.test.mjs", path: "a > first" },
  { index: 1, testFile: "tests/unit/a.test.mjs", path: "a > second" },
];
const EDITED = COVERAGE.map((e, i) => (i === 0 ? { ...e, path: "a > renamed" } : e));

/** Keys whose digest is equal between two digest maps. */
const sameKeys = (a, b) => KEYS.filter((k) => a[k] === b[k]);

/** A version-2 approved note: arch_subject recorded on recordedCov, frontmatter now carrying currentCov. */
function approvedWith(recordedCov, currentCov) {
  const recordedOn = withCov(recordedCov);
  return withData({
    requirementCoverage: currentCov,
    phase: "arch-approved",
    arch_verdict: "approved",
    arch_subject: noteSubjectDigest(recordedOn),
    arch_subject_version: String(ARCH_SUBJECT_VERSION),
  });
}

/** classifyStoryGate input for an approved note recorded on recordedCov, judged on the note carrying currentCov. */
function gateFor(recordedCov, currentCov) {
  const current = withCov(currentCov);
  return {
    problemId: STORY,
    notePath: `notes/${STORY}.md`,
    noteExists: true,
    phase: "arch-approved",
    readError: null,
    branch: "staging",
    archVerdict: "approved",
    archSubject: noteSubjectDigest(withCov(recordedCov)),
    archSubjectVersion: String(ARCH_SUBJECT_VERSION),
    currentSubject: noteSubjectDigest(current),
    legacySubject: noteLegacySubjectDigest(current),
    preCarveOutSubject: notePreCarveOutSubjectDigest(current),
    v1Subject: noteV1SubjectDigest(current),
  };
}

describe("requirementCoverage digest binding: absent or null", () => {
  it("a note without requirementCoverage digests to the pinned pre-story values in all four forms", () => {
    expect(FIXTURE.data.requirementCoverage).toBeUndefined();
    expect(digestsOf(FIXTURE)).toEqual(PINNED);
  });

  it("a note with requirementCoverage null or undefined digests to the same pinned values in all four forms", () => {
    expect(digestsOf(withCov(null))).toEqual(PINNED);
    expect(digestsOf(withCov(undefined))).toEqual(PINNED);
  });
});

describe("requirementCoverage digest binding: present", () => {
  it("adding requirementCoverage changes each of the four digests", () => {
    const withMap = digestsOf(withCov(COVERAGE));
    expect(sameKeys(withMap, PINNED)).toEqual([]);
    expect(Object.values(withMap).every((d) => /^[0-9a-f]{32}$/.test(d))).toBe(true);
  });

  it("changing one entry's index, testFile or path changes each of the four digests", () => {
    const base = digestsOf(withCov(COVERAGE));
    const byIndex = digestsOf(withCov(COVERAGE.map((e, i) => (i === 0 ? { ...e, index: 2 } : e))));
    const byTestFile = digestsOf(withCov(COVERAGE.map((e, i) => (i === 0 ? { ...e, testFile: "tests/unit/b.test.mjs" } : e))));
    const byPath = digestsOf(withCov(EDITED));
    expect(sameKeys(byIndex, base)).toEqual([]);
    expect(sameKeys(byTestFile, base)).toEqual([]);
    expect(sameKeys(byPath, base)).toEqual([]);
  });

  it("adding an entry or removing an entry changes each of the four digests", () => {
    const base = digestsOf(withCov(COVERAGE));
    const added = digestsOf(withCov([...COVERAGE, { index: 2, testFile: "tests/unit/a.test.mjs", path: "a > third" }]));
    const removed = digestsOf(withCov(COVERAGE.slice(0, 1)));
    expect(sameKeys(added, base)).toEqual([]);
    expect(sameKeys(removed, base)).toEqual([]);
  });
});

describe("requirementCoverage digest binding: excluded fields", () => {
  it("requirementCoverageRecord, testFiles, phase, updated and arch fields leave all four digests unchanged", () => {
    const base = digestsOf(withCov(COVERAGE));
    const noisy = withData({
      requirementCoverage: COVERAGE,
      requirementCoverageRecord: [{ index: 0, testFile: "tests/unit/a.test.mjs", path: "a > first", status: "passed" }],
      testFiles: ["tests/unit/a.test.mjs"],
      phase: "arch-approved",
      updated: 1798749219594,
      arch_verdict: "approved",
      arch_round: 2,
      arch_ledger: ["1|a.mjs"],
      arch_subject: "recorded-subject",
      arch_subject_version: "2",
    });
    expect(digestsOf(noisy)).toEqual(base);
  });
});

describe("requirementCoverage staleness checks", () => {
  it("storyChangedSinceArch reports changed true after a post-approval requirementCoverage edit", () => {
    const result = storyChangedSinceArch(approvedWith(COVERAGE, EDITED), STORY);
    expect(result.changed).toBe(true);
  });

  it("storyChangedSinceArchAtShip reports changed true after a post-approval requirementCoverage edit", () => {
    const result = storyChangedSinceArchAtShip(approvedWith(COVERAGE, EDITED), STORY);
    expect(result.changed).toBe(true);
  });

  it("classifyStoryGate returns story_changed_since_arch for the edited note's digests", () => {
    const result = classifyStoryGate(gateFor(COVERAGE, EDITED));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("story_changed_since_arch");
  });

  it("with requirementCoverage unchanged all three checks pass", () => {
    expect(storyChangedSinceArch(approvedWith(COVERAGE, COVERAGE), STORY).changed).toBe(false);
    expect(storyChangedSinceArchAtShip(approvedWith(COVERAGE, COVERAGE), STORY).changed).toBe(false);
    expect(classifyStoryGate(gateFor(COVERAGE, COVERAGE))).toEqual({ ok: true });
  });
});

describe("requirementCoverage ARCH rebase", () => {
  it("computeArchVerdict rebases to round 1 with an empty ledger after a requirementCoverage edit", () => {
    const recordedSubject = noteSubjectDigest(withCov(COVERAGE));
    const edited = withCov(EDITED);
    const r = computeArchVerdict({
      priorLedger: [findingKey({ item: 1, file: "a.mjs" })],
      priorRound: 2,
      submitted: [],
      recordedSubject,
      currentSubject: noteSubjectDigest(edited),
      legacySubject: noteLegacySubjectDigest(edited),
      preCarveOutSubject: notePreCarveOutSubjectDigest(edited),
      v1Subject: noteV1SubjectDigest(edited),
      recordedVersion: String(ARCH_SUBJECT_VERSION),
    });
    expect(r.rebased).toBe(true);
    expect(r.round).toBe(1);
    expect(r.ledger).toEqual([]);
  });
});

describe("requirementCoverage tool description", () => {
  it("ARCH_SUBJECT_VERSION is still 2", () => {
    expect(ARCH_SUBJECT_VERSION).toBe(2);
  });

  it("TOOL_DESCRIPTION names requirementCoverage in the rebase sentence", () => {
    expect(TOOL_DESCRIPTION).toContain("when present, preCommands or requirementCoverage rebases it");
    expect(TOOL_DESCRIPTION).not.toContain("when present, preCommands rebases it");
  });

  it("the MCP surface golden carries the same rebase sentence", () => {
    const golden = readFileSync(GOLDEN_PATH, "utf8");
    expect(golden).toContain("when present, preCommands or requirementCoverage rebases it");
    expect(golden).not.toContain("when present, preCommands rebases it");
  });
});
