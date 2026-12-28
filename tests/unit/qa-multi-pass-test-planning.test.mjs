// CREATE FILE: tests/unit/qa-multi-pass-test-planning.test.mjs
/**
 * Witness for backlog.fix.qa-multi-pass-test-planning.
 *
 * Covers AC1-AC10. Reads the QA, PO and ARCH governor prompts, the story-sizing design note, the
 * Dispatcher routes (CLAUDE.md, the qa skill, both child templates) and the shell Cursor rule, and
 * checks durable phrases inside the section each rule lives in. Pure file reads: no subprocess, no network and
 * no real config. HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() for the run.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderShellCursorRule } from "../../scripts/sync-cursor-rules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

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

/** Text from startMarker to the next endMarker after it ("" when startMarker is absent). */
function between(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) return "";
  const end = src.indexOf(endMarker, start + startMarker.length);
  return src.slice(start, end === -1 ? src.length : end);
}

/** The first "- " bullet of a file's On Governor return section that includes `needle` ("" when absent). */
function returnBullet(src, needle) {
  const sec = between(src, "\n## On Governor return", "\n## ");
  return sec.split("\n").find((l) => l.startsWith("- ") && l.includes(needle)) || "";
}

/** The phrases `text` does not contain; asserted once, outside any loop. */
const missing = (text, phrases) => phrases.filter((p) => !text.includes(p));

const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
let savedEnv;
let tmpHome;

beforeAll(() => {
  savedEnv = { ...process.env };
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-qa-multipass-"));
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

const QA_PROMPT = ".rks/prompts/governor-qa.md";
const MULTI_PASS = "## Multi-Pass Test Planning (Path 2)";
const CLAUDE_NEEDLE = "**QA Governor returns `failed` with `reason: 'qa_incomplete'`**";

describe("governor-qa.md Multi-Pass Test Planning (Path 2)", () => {
  it("AC1 a pass that cannot finish writes only checked blocks, folds only their test files, records QA Progress under an exact heading line, defines the marker line, leaves draft and returns qa_incomplete", () => {
    const s = section(read(QA_PROMPT), MULTI_PASS);
    expect(s).not.toBe("");
    expect(missing(s, [
      "as a line of its own holding exactly `## QA Progress`, with nothing before or after it on the line",
      "optionally followed by spaces or tabs and then an optional carriage return, with nothing else on the line, is a QA Progress marker line",
    ])).toEqual([]);
    expect(missing(s, [
      "`rks_exhaustive_search` `results[].text`",
      "each REPLACE differing from its SEARCH",
      "`rks_test_block_check` run with `gateIssues` empty",
      "Fold into testFiles and targetFiles only the test files whose blocks you wrote",
      "under a `## QA Progress` heading",
      "the git anchor step 4's exhaustive search returned",
      "Leave the phase at `draft`",
      "`reason: 'qa_incomplete'`",
    ])).toEqual([]);
    expect(s).toMatch(/marked `done`[^\n]*or `remaining`/);
  });

  it("AC2 a later pass treats QA Progress as a place to look, re-checks written blocks, continues, removes every progress section, reads the note back and returns failed if a marker line remains", () => {
    const s = section(read(QA_PROMPT), MULTI_PASS);
    expect(s).not.toBe("");
    expect(missing(s, [
      "deleting each progress section QA wrote, heading line included",
      "reading the note back with `dendron_read_note` before step c",
      "If any QA Progress marker line (step 2) is still in the note",
      "do not run step c: return `failed` quoting the line",
    ])).toEqual([]);
    expect(missing(s, [
      "treats `## QA Progress` as a place to look, not as evidence",
      "re-run step 4's exhaustive search",
      "re-run `rks_test_block_check` on the blocks already written",
      "fix any that no longer hold",
      "continue with the remaining files",
      "remove the `## QA Progress` section, run step c",
    ])).toEqual([]);
  });

  it("AC3 a pass that moves nothing from remaining to done returns qa_no_progress", () => {
    const s = section(read(QA_PROMPT), MULTI_PASS);
    expect(s).toMatch(/moves no test file from `remaining` to `done`[^\n]*`reason: 'qa_no_progress'`/);
  });
});

describe("governor-qa.md step c0 and return contract", () => {
  it("AC4 step c0 sits between b4 and c and forbids step c until every invalidated witness and every create test-file target is authored", () => {
    const src = read(QA_PROMPT);
    const b4 = src.indexOf("   b4. Test-block check.");
    const c0 = src.indexOf("   c0. ");
    const c = src.indexOf("   c. mcp__rks__dendron_update_field(");
    expect(b4).toBeGreaterThan(-1);
    expect(c0).toBeGreaterThan(b4);
    expect(c).toBeGreaterThan(c0);
    expect(missing(src.slice(c0, c), [
      "Completeness check",
      "in testFiles and in targetFiles (op: 'edit')",
      "a block whose REPLACE differs from its SEARCH",
      "every `op: 'create'` test-file target must have its block",
      "do not run step c",
    ])).toEqual([]);
  });

  it("AC5 QA still never proposes a split, uses only passed, failed and review, and Rules list the incomplete return shape", () => {
    const src = read(QA_PROMPT);
    const statuses = [...new Set([...src.matchAll(/status: '([a-z-]+)'/g)].map((m) => m[1]))].sort();
    expect(src).toMatch(/never proposes a split/i);
    expect(src).not.toMatch(/status: ['"]?(decompose|needs-user|needs-split)\b/);
    expect(statuses).toEqual(["failed", "passed", "review"]);
    expect(section(src, "## Story Boundaries — QA Never Proposes a Split (Path 2)")).toContain("or on a pass that could not finish");
    expect(section(src, "## Rules")).toContain("{ status: 'failed', reason: 'qa_incomplete' | 'qa_no_progress'");
  });
});

describe("PO prompt and sizing contract treat test-planning load as size", () => {
  it("AC6 governor-po.md Decomposition Rules forbid sibling stories for test-planning load and carry it across QA passes", () => {
    const rules = between(read(".rks/prompts/governor-po.md"), "## Decomposition Rules", "## Chain");
    expect(rules).not.toBe("");
    expect(missing(rules, [
      "__MUST — Test-planning load is size, not a split ground__",
      "It MUST NOT create sibling stories",
      "across several passes",
      "verified verbatim and statically checked",
    ])).toEqual([]);
  });

  it("AC7 design.story-sizing-contract.md section 3 resolves test-planning load across QA passes", () => {
    const s3 = between(read("notes/design.story-sizing-contract.md"), "\n## 3.", "\n## 4.").replace(/\s+/g, " ");
    expect(s3).not.toBe("");
    expect(missing(s3, [
      "Test-planning load is the same pressure, one stage earlier.",
      "not by sibling stories and not by lowering a check",
      "carrying the work across QA passes",
    ])).toEqual([]);
  });
});

describe("Dispatcher routes for qa_incomplete", () => {
  it("AC8 CLAUDE.md On Governor return re-runs QA on qa_incomplete, never PO, with precedence and a no-progress wait", () => {
    const bullet = returnBullet(read("CLAUDE.md"), CLAUDE_NEEDLE);
    expect(bullet).not.toBe("");
    expect(bullet).not.toMatch(/QA defect/i);
    expect(missing(bullet, [
      "takes precedence over the generic `failed` route",
      "Re-run `/qa` on the same story without asking",
      "Do not route it to PO",
      "`reason: 'qa_no_progress'`",
      "`remaining` list did not shrink",
      "wait for user direction",
    ])).toEqual([]);
  });

  it("AC8 qa SKILL.md On Return re-runs QA on qa_incomplete, never PO, with precedence and a no-progress wait", () => {
    const qa = read(".claude/skills/qa/SKILL.md");
    const onReturn = qa.slice(Math.max(0, qa.indexOf("## On Return")));
    const line = onReturn.split("\n").find((l) => l.startsWith("QA Governor returns `failed` with `reason: 'qa_incomplete'`")) || "";
    expect(qa).toContain("## On Return");
    expect(line).not.toBe("");
    expect(line).not.toMatch(/QA defect/i);
    expect(missing(line, [
      "takes precedence over the generic `failed` route",
      "Re-run QA on the same story without asking",
      "Never route it to PO",
      "in the Dispatcher's `CLAUDE.md` (On Governor return)",
      "`reason: 'qa_no_progress'`",
      "`remaining` list did not shrink",
      "wait for the user",
    ])).toEqual([]);
  });

  it("AC8 templates/generic/CLAUDE.md On Governor return re-runs QA on qa_incomplete with precedence and a no-progress wait", () => {
    const bullet = returnBullet(read("templates/generic/CLAUDE.md"), CLAUDE_NEEDLE);
    expect(bullet).not.toBe("");
    expect(missing(bullet, [
      "takes precedence over the generic `failed` route",
      "Re-run QA on the same story without asking",
      "Do not route it to PO",
      "`reason: 'qa_no_progress'`",
      "`remaining` list did not shrink",
      "wait for user direction",
    ])).toEqual([]);
  });

  it("AC8 templates/base/CLAUDE.md On Governor return re-runs /qa on qa_incomplete with precedence and a no-progress wait", () => {
    const bullet = returnBullet(read("templates/base/CLAUDE.md"), "**`/qa` returns `failed` with `reason: 'qa_incomplete'`**");
    expect(bullet).not.toBe("");
    expect(missing(bullet, [
      "takes precedence over the generic `failed` route",
      "Re-run `/qa` on the same story without asking",
      "Do not route it to PO",
      "`reason: 'qa_no_progress'`",
      "`remaining` list did not shrink",
      "wait for user direction",
    ])).toEqual([]);
  });

  it("the shell Cursor rule carries the CLAUDE.md qa_incomplete bullet and matches a fresh render of CLAUDE.md", () => {
    const claude = read("CLAUDE.md");
    const bullet = returnBullet(claude, CLAUDE_NEEDLE);
    const mdc = read(".cursor/rules/rks-shell-dispatcher.mdc");
    expect(bullet).not.toBe("");
    expect(mdc.split("\n")).toContain(bullet);
    expect(mdc).toBe(renderShellCursorRule(claude));
  });
});

describe("QA allowlist and ARCH gate for a partial QA pass", () => {
  it("AC9 governor-qa.md Tool Allowlist lists rks_exhaustive_search under Allowed", () => {
    const allowed = between(read(QA_PROMPT), "## Tool Allowlist", "NOT Allowed");
    expect(allowed).toContain("Allowed:");
    expect(allowed.split("\n")).toContain("  - rks_exhaustive_search");
  });

  it("AC10 governor-arch.md Item 6 blocks a draft story or any QA Progress marker line, is not keyed on phase other than ready, tells ARCH not to rely on rks_arch_verdict to refuse it, and the checklist stays 1 to 11", () => {
    const arch = read(".rks/prompts/governor-arch.md");
    const item6 = between(arch, "**Item 6", "**Item 7");
    const items = [...arch.matchAll(/^[ \t]*\*\*Item (\d+)/gm)].map((m) => Number(m[1]));
    expect(item6).toContain("Wrong-phase validation");
    expect(missing(item6, [
      "frontmatter `phase`",
      "When the phase is `draft`",
      "`## QA Progress`",
      "Raise a blocking finding under this item, anchored to the story note",
      "Do not key this rule on the phase being something other than `ready`",
      "at `arch-approved` is legitimate",
      "Raise this finding yourself: do not rely on `rks_arch_verdict` to refuse an approval of such a story.",
      "every line of the story note",
      "any line of the note (fenced blocks included) reads `## QA Progress`, optionally followed by spaces or tabs and then an optional carriage return, with nothing else on the line",
      "remove every such `## QA Progress` line with the section under it",
    ])).toEqual([]);
    expect(item6).not.toContain("itself does not refuse such a story");
    expect(item6).not.toMatch(/`rks_arch_verdict`(?: itself)? (?:refuses|does not refuse)/);
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(arch.split("11-item mechanical checklist").length - 1).toBe(1);
  });
});
