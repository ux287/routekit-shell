/**
 * backlog.fix.ship-refuses-story-changed-since-arch (AC7): storyChangedSinceArchAtShip, the ship-time
 * approval check runStoryShipTool and runGitPR apply. A versioned approval gets the verdict of
 * storyChangedSinceArch; an unversioned one gets the compat-digest rule classifyStoryGate applies.
 */
import { describe, it, expect } from "vitest";
import {
  ARCH_SUBJECT_VERSION,
  noteSubjectDigest,
  noteV1SubjectDigest,
  noteLegacySubjectDigest,
  notePreCarveOutSubjectDigest,
  storyChangedSinceArch,
  storyChangedSinceArchAtShip,
} from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";

const ID = "backlog.fix.fixture";
const BODY = "## Problem\n\nThe ship does not re-check the story.\n\n## Acceptance Criteria\n\n- [ ] AC1 — the ship re-checks it\n";
const NO_MATCH = "0".repeat(32);

/** A parseFrontmatter-shaped note ({ data, content }) with a subject to digest. */
function note(data = {}, content = BODY) {
  return {
    data: {
      id: ID,
      targetFiles: [{ path: "src/a.mjs", op: "edit" }],
      testRequirements: ["the ship re-checks the story"],
      ...data,
    },
    content,
  };
}
const approved = (data = {}) => note({ arch_verdict: "approved", ...data });
const verdict = (result) => ({ changed: result.changed, failedClosed: result.failedClosed });

describe("storyChangedSinceArchAtShip — versioned approvals match storyChangedSinceArch", () => {
  it("passes a current-version approval whose subject is unchanged", () => {
    const parsed = approved({ arch_subject_version: String(ARCH_SUBJECT_VERSION) });
    parsed.data.arch_subject = noteSubjectDigest(parsed);
    const result = storyChangedSinceArchAtShip(parsed, ID);
    expect(result.changed).toBe(false);
    expect(result).toEqual(storyChangedSinceArch(parsed, ID));
  });

  it("refuses a current-version approval whose body changed", () => {
    const recorded = approved({ arch_subject_version: String(ARCH_SUBJECT_VERSION) });
    recorded.data.arch_subject = noteSubjectDigest(recorded);
    const amended = { data: recorded.data, content: `${BODY}- [ ] AC2 — added after ARCH\n` };
    const result = storyChangedSinceArchAtShip(amended, ID);
    expect(result.changed).toBe(true);
    expect(result.message).toContain(ID);
    expect(result).toEqual(storyChangedSinceArch(amended, ID));
  });

  it("fails closed on a present arch_subject_version that is not current", () => {
    const parsed = approved({ arch_subject: NO_MATCH, arch_subject_version: "1" });
    const result = storyChangedSinceArchAtShip(parsed, ID);
    expect(verdict(result)).toEqual({ changed: true, failedClosed: true });
    expect(result).toEqual(storyChangedSinceArch(parsed, ID));
  });
});

describe("storyChangedSinceArchAtShip — unversioned approvals take the compat-digest rule", () => {
  it("refuses an unversioned approval whose arch_subject matches no compat digest", () => {
    const parsed = approved({ arch_subject: NO_MATCH });
    const result = storyChangedSinceArchAtShip(parsed, ID);
    expect(result.changed).toBe(true);
    expect(result.message).toContain(ID);
    // storyChangedSinceArch skips this approval (arch_subject_unversioned); the ship takes the stricter rule.
    expect(storyChangedSinceArch(parsed, ID).changed).toBe(false);
  });

  it("passes an unversioned approval recorded as the v1 digest", () => {
    const parsed = approved();
    parsed.data.arch_subject = noteV1SubjectDigest(parsed);
    expect(storyChangedSinceArchAtShip(parsed, ID).changed).toBe(false);
  });

  it("passes an unversioned approval recorded as the legacy digest", () => {
    const parsed = approved();
    parsed.data.arch_subject = noteLegacySubjectDigest(parsed);
    expect(storyChangedSinceArchAtShip(parsed, ID).changed).toBe(false);
  });

  it("passes an unversioned approval recorded as the pre-carve-out digest", () => {
    const parsed = approved();
    parsed.data.arch_subject = notePreCarveOutSubjectDigest(parsed);
    expect(storyChangedSinceArchAtShip(parsed, ID).changed).toBe(false);
  });
});

describe("storyChangedSinceArchAtShip — ungated and fail-closed cases", () => {
  it("passes when arch_verdict is not approved", () => {
    const parsed = note({ arch_verdict: "needs-revision", arch_subject: NO_MATCH });
    expect(storyChangedSinceArchAtShip(parsed, ID).changed).toBe(false);
  });

  it("passes an approval with no arch_subject", () => {
    expect(storyChangedSinceArchAtShip(approved(), ID).changed).toBe(false);
  });

  it("fails closed on an unversioned non-string arch_subject", () => {
    const result = storyChangedSinceArchAtShip(approved({ arch_subject: 42 }), ID);
    expect(verdict(result)).toEqual({ changed: true, failedClosed: true });
  });

  it("fails closed on a current-version non-string arch_subject, which it never delegates", () => {
    const parsed = approved({ arch_subject: 42, arch_subject_version: String(ARCH_SUBJECT_VERSION) });
    const result = storyChangedSinceArchAtShip(parsed, ID);
    expect(verdict(result)).toEqual({ changed: true, failedClosed: true });
    expect(result.message).toContain(ID);
    // storyChangedSinceArch reports this case without failedClosed; the ship-time check is stricter.
    expect(storyChangedSinceArch(parsed, ID).failedClosed).toBe(false);
  });

  it("fails closed on a non-string arch_subject whose arch_subject_version is not current", () => {
    // AC7 rule 2 applies whatever arch_subject_version is: current, present but not current, or absent.
    const parsed = approved({ arch_subject: 42, arch_subject_version: "1" });
    const result = storyChangedSinceArchAtShip(parsed, ID);
    expect(verdict(result)).toEqual({ changed: true, failedClosed: true });
    expect(result.message).toContain(ID);
    expect(result.message).toContain("not a string");
  });

  it("fails closed when computing a digest throws", () => {
    const parsed = approved({ arch_subject: NO_MATCH });
    Object.defineProperty(parsed, "content", { get() { throw new Error("digest input unreadable"); } });
    const result = storyChangedSinceArchAtShip(parsed, ID);
    expect(verdict(result)).toEqual({ changed: true, failedClosed: true });
  });

  it("returns the result shape of storyChangedSinceArch", () => {
    const result = storyChangedSinceArchAtShip(approved({ arch_subject: NO_MATCH }), ID);
    expect(Object.keys(result)).toEqual(
      expect.arrayContaining(["changed", "gated", "failedClosed", "recorded", "recordedVersion", "current", "message"]),
    );
  });
});
