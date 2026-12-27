// CREATE FILE: tests/unit/governor-arch-qa-refusal-prompt.test.mjs
/**
 * Witness for backlog.fix.prompts-describe-arch-verdict-qa-refusal (AC1-AC5).
 *
 * governor-arch.md step 3a, step 3c and the Graceful Degradation section must describe the
 * rks_arch_verdict story_not_qa_complete refusal (backlog.fix.arch-verdict-refuses-qa-incomplete-story),
 * Item 6 must not, and the change must only add text. Pure filesystem reads: no subprocess
 * spawns, so the Subprocess Timeout Rule does not apply. Every assertion runs unconditionally.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ARCH_PATH = path.join(ROOT, ".rks", "prompts", "governor-arch.md");
const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let tmpHome = "";
let arch = "";

beforeAll(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-arch-qa-refusal-"));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
  arch = fs.readFileSync(ARCH_PATH, "utf8");
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// Text from the first occurrence of `start` to the first occurrence of `end` after it ("" when either is absent).
function between(src, start, end) {
  const a = src.indexOf(start);
  if (a === -1) return "";
  const b = src.indexOf(end, a + start.length);
  return b === -1 ? "" : src.slice(a, b);
}

// Lines from the line equal to `heading` up to the next line starting with "## " ("" when absent).
function section(src, heading) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return "";
  const next = lines.slice(start + 1).findIndex((l) => l.startsWith("## "));
  return lines.slice(start, next === -1 ? lines.length : start + 1 + next).join("\n");
}

// Hard line wraps joined, so a phrase matches across a wrap.
const flat = (s) => s.replace(/\s+/g, " ");
const missing = (text, needles) => needles.filter((n) => !text.includes(n));

const STEP3A_BEFORE = [
  "      __Check the response.__ `ok: false` with `read_back_mismatch` means the verdict was NOT",
  "      recorded: STOP and return `{ status: 'failed', error, summary }`. Report the `verdict`",
  "      and `phase` the tool read back off the note — never what you expected them to be.",
].join("\n");
const STEP3C_BEFORE = [
  "   c. __Do NOT write the phase.__ `rks_arch_verdict` in step (a) already advanced it to",
  "      `arch-approved` if and only if it computed `approved`, and left the story at `ready`",
  "      on `needs-revision`. There is nothing for you to do here.",
].join("\n");
const GD_BEFORE = [
  "  at `ready`. Report those `gateIssues` as needs-revision findings; do not treat them as a",
  "  tooling failure. The same applies when `gateIssues` carries `anchor_only_edit_target` or",
  "  `anchored_location_unedited` entries.",
].join("\n");
const GD_STATUS_BEFORE = [
  "- The skipped story's `stories[]` entry carries whatever status `rks_arch_verdict` returned for",
  "  it: `approved` when the verdict advanced it, or `needs-revision` when `gateIssues` blocked it.",
].join("\n");

describe("governor-arch.md describes the rks_arch_verdict story_not_qa_complete refusal", () => {
  it("AC1 step 3a keeps the read_back_mismatch STOP rule and handles a story_not_qa_complete refusal as needs-revision without stopping", () => {
    const rawStep3a = between(arch, "__Check the response.__", "\n   b. Write the narrative");
    const step3a = flat(rawStep3a);
    expect(rawStep3a).not.toBe("");
    expect(missing(step3a, [
      "`ok: false` with `read_back_mismatch` means the verdict was NOT recorded: STOP and return `{ status: 'failed', error, summary }`.",
      "story_not_qa_complete",
      "`phase_draft`",
      "`qa_progress_section`",
      "wrote nothing",
      "the story is not approved",
      "This is not a tooling error: do not STOP.",
      "Still run step (b) for this story",
      "`**Verdict:** none recorded (story_not_qa_complete refusal)`",
      "an old `**Verdict:** approved` line does not survive the refusal",
      "Report its `stories[]` entry as `needs-revision` with an Item 6 finding",
      "quotes the `error` and `reasons`",
      "go on to the next story",
    ])).toEqual([]);
    expect(step3a).not.toContain("Skip step (b)");
    // The refusal paragraph itself carries the local override of the generic Rules line "Error -> STOP":
    // the not-a-tooling-error / do-not-STOP sentence sits in the paragraph naming story_not_qa_complete,
    // not in the read_back_mismatch paragraph.
    const refusalPara = flat(rawStep3a.split(/\n\s*\n/).find((p) => p.includes("story_not_qa_complete")) || "");
    expect(refusalPara).toContain("This is not a tooling error: do not STOP.");
    expect(refusalPara).not.toContain("read_back_mismatch");
  });

  it("AC2 step 3c says a refusal leaves the phase as it was and a needs-revision verdict on a draft story leaves it at draft", () => {
    const step3c = flat(between(arch, "__Do NOT write the phase.__", "Section format:"));
    expect(step3c).not.toBe("");
    expect(missing(step3c, [
      "There is nothing for you to do here.",
      "a `story_not_qa_complete` refusal (step a) wrote nothing, so the phase stays as it was",
      "a `needs-revision` verdict on a story at `draft` leaves it at `draft`",
    ])).toEqual([]);
  });

  it("AC3 Graceful Degradation says a draft or QA Progress story is not approved, keeps its phase and is reported needs-revision, and keeps its existing rules", () => {
    const raw = section(arch, "## Graceful Degradation");
    const gd = flat(raw);
    expect(raw).not.toBe("");
    expect(missing(gd, [
      "story_not_qa_complete",
      "A story at phase `draft`, or with a `## QA Progress` line, is not approved on this path",
      "keeps its phase",
      "Report it as `needs-revision`",
      "When no `gateIssues` block the call, the tool refuses the empty-findings call with `story_not_qa_complete` and writes nothing, so the story keeps its phase.",
      "When `gateIssues` do block it",
      "there is no refusal: the `needs-revision` verdict is recorded as the exception above describes",
      "on a refusal that section also says no verdict was recorded",
      "When the tool returned no status because it refused the call with `story_not_qa_complete`, the entry is `needs-revision` too.",
      "With nothing blocking it",
      "A story that touches a guard is not approved on this path",
      "SKIPPED: RAG unavailable",
      "skipped: 'rag_unavailable'",
    ])).toEqual([]);
    const statusSentence = gd.indexOf("or `needs-revision` when `gateIssues` blocked it.");
    const refusedEntry = gd.indexOf("When the tool returned no status because it refused the call with `story_not_qa_complete`");
    expect(statusSentence).toBeGreaterThan(-1);
    expect(refusedEntry).toBeGreaterThan(statusSentence);
  });

  it("AC4 Item 6 does not name story_not_qa_complete and the checklist still numbers 1 to 11", () => {
    const lines = arch.split("\n");
    const i6 = lines.findIndex((l) => /^\s*\*\*Item 6\b/.test(l));
    const i7 = lines.findIndex((l) => /^\s*\*\*Item 7\b/.test(l));
    const item6 = i6 >= 0 && i7 > i6 ? lines.slice(i6, i7).join("\n") : "";
    const items = lines.map((l) => /^[ \t]*\*\*Item (\d+)/.exec(l)).filter(Boolean).map((m) => Number(m[1]));
    expect(i6).toBeGreaterThan(-1);
    expect(i7).toBeGreaterThan(i6);
    expect(item6).toContain("Wrong-phase validation");
    expect(item6).not.toContain("story_not_qa_complete");
    expect(arch).toContain("story_not_qa_complete");
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("AC5 the pre-existing step 3a, step 3c and Graceful Degradation lines survive verbatim and contiguous", () => {
    expect(missing(arch, [STEP3A_BEFORE, STEP3C_BEFORE, GD_BEFORE, GD_STATUS_BEFORE])).toEqual([]);
    expect(between(arch, STEP3A_BEFORE, "\n   b. Write the narrative")).toContain("story_not_qa_complete");
    expect(between(arch, STEP3C_BEFORE, "Section format:")).toContain("story_not_qa_complete");
    expect(between(arch, GD_BEFORE, "\n- Write an `## ARCH Guidance` section")).toContain("story_not_qa_complete");
    expect(between(arch, GD_STATUS_BEFORE, "\n  That `stories[]` entry also carries")).toContain("story_not_qa_complete");
  });
});
