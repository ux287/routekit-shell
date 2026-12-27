// CREATE FILE: tests/unit/qa-partial-pass-demotes-to-draft.test.mjs
/**
 * Witness for backlog.fix.qa-partial-pass-demotes-to-draft.
 *
 * Covers AC1-AC5. Reads .rks/prompts/governor-qa.md and checks durable phrases on the Path 2 step 5 a0
 * line (the phase precondition this story adds before step 5a) and on the step 3 line of the Multi-Pass
 * Test Planning (Path 2) section, which backlog.fix.qa-multi-pass-test-planning adds and this story extends. Pure file reads: no subprocess, no network and no real config. HOME, USERPROFILE
 * and XDG_CONFIG_HOME point under os.tmpdir() for the run.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const QA_PROMPT = path.join(ROOT, ".rks/prompts/governor-qa.md");
const MULTI_PASS = "## Multi-Pass Test Planning (Path 2)";
const STEP3_START = "3. Leave the phase at `draft`";
const A0_START = "   a0. Phase precondition, before step 5a";
const STEP5 = "5. Update the story note:";
const FIRST_WRITE = "field: 'testRequirements'";

const readQa = () => fs.readFileSync(QA_PROMPT, "utf8");

/** Lines from the line equal to `heading` up to the next line starting with "## " ("" when absent). */
function section(src, heading) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
}

/** The step 3 line of the Multi-Pass section ("" when absent). */
const step3Of = (src) => section(src, MULTI_PASS).split("\n").find((l) => l.startsWith(STEP3_START)) || "";

/** The Path 2 step 5 a0 line ("" when absent). */
const a0Of = (src) => src.split("\n").find((l) => l.startsWith(A0_START)) || "";

/** The phrases `text` does not contain; asserted once, outside any loop. */
const missing = (text, phrases) => phrases.filter((p) => !text.includes(p));

const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
let savedEnv;
let tmpHome;

beforeAll(() => {
  savedEnv = { ...process.env };
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-qa-partial-pass-"));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("governor-qa.md step 5 a0 phase precondition and Multi-Pass step 3", () => {
  it("AC1 Multi-Pass step 3 keeps leave-at-draft and qa_incomplete, says draft is the only phase that admits neither ARCH approval nor a build, cites Item 6, refers back to step 5 a0 and does not name rks_arch_verdict", () => {
    const step3 = step3Of(readQa());
    expect(step3).not.toBe("");
    expect(missing(step3, [
      "Leave the phase at `draft`",
      "`reason: 'qa_incomplete'`",
      "A partial pass never leaves the story at a phase that admits ARCH approval or a build",
      "`draft` is the only such phase",
      "`governor-arch.md` Item 6 blocks ARCH approval of a `draft` story",
      "Step 5 a0 has already moved a story that started at `ready`, `arch-approved`, `planned` or `executed` to `draft` before step 5a",
    ])).toEqual([]);
    expect(step3).not.toContain("rks_arch_verdict");
  });

  it("AC2 step 5 a0 sits after the step 5 line and before the testRequirements write and moves a ready, arch-approved, planned or executed story to draft, reading back each phase write, and step c restores ready", () => {
    const src = readQa();
    const a0 = a0Of(src);
    const at = a0 === "" ? -1 : src.indexOf(a0);
    const step5 = src.indexOf(STEP5);
    expect(a0).not.toBe("");
    expect(step5).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(step5);
    expect(at).toBeLessThan(src.indexOf(FIRST_WRITE));
    expect(missing(a0, [
      "every Path 2 pass, complete or partial, settles the story's phase before its first write of any kind",
      "A story at `ready`, `arch-approved`, `planned` or `executed` admits ARCH approval or a build, so move it to `draft` before step 5a",
      "reading the note back with `dendron_read_note` after each phase write",
      "from `ready`, write `draft`",
      "from `arch-approved`, `planned` or `executed`, write `ready` and then `draft`",
      "A story already at `draft` needs no phase write",
      "A pass that completes moves the story back to `ready` at step c",
      "a pass that stops for any other reason after the move leaves it at `draft`",
    ])).toEqual([]);
  });

  it("AC3 step 5 a0 says a refused or unconfirmed phase write writes nothing else and returns failed with the refusal quoted", () => {
    const a0 = a0Of(readQa());
    expect(a0).not.toBe("");
    expect(a0).toContain(
      "If a phase write is refused, or its read-back does not show the phase written, write nothing else (no field, no block and no `## QA Progress` section), and return `failed` with the refusal quoted and the phase the read-back shows.",
    );
  });

  it("AC4 step 5 a0 says at executing or any other phase the pass writes nothing and returns failed naming the phase", () => {
    const a0 = a0Of(readQa());
    expect(a0).not.toBe("");
    expect(a0).toContain(
      "At `executing` or any other phase (for example `committed`, `integrated`, `released` or `decomposed`), write nothing and return `failed` naming the phase.",
    );
  });

  it("AC5 the Multi-Pass section and the a0 line add no status, field or call literal, the prompt keeps one phase write and its statuses stay failed, passed and review", () => {
    const src = readQa();
    const s = section(src, MULTI_PASS);
    const a0 = a0Of(src);
    const statuses = [...new Set([...src.matchAll(/status: '([a-z-]+)'/g)].map((m) => m[1]))].sort();
    const a0Literals = ["status: '", "field: '", "mcp__rks__dendron_edit_note(", "mcp__rks__rks_test_block_check(", "dendron_update_field({"].filter((p) => a0.includes(p));
    expect(s).not.toBe("");
    expect(a0).not.toBe("");
    expect(s).not.toContain("status: '");
    expect(s).not.toContain("field: 'phase'");
    expect(a0Literals).toEqual([]);
    expect(src.split("field: 'phase'").length - 1).toBe(1);
    expect(statuses).toEqual(["failed", "passed", "review"]);
  });
});
