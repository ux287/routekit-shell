// backlog.fix.done-in-code-record-after-gh-pr-merge-removal
//
// Pins the doneInCode record of agents.git-agent-workflow-rails after the gh_pr_merge tool was
// removed on purpose, and binds the audit paper's Verdicts row to the manifest entry's evidence
// (nothing else compares the two). Reads repo files only; spawns no subprocess.
// Ids are kept without the leading prefix and joined at run time.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const P = "backlog" + ".";
const ROW_NOTE = "agents.git-agent-workflow-rails";
const ENTRY_ID = P + ROW_NOTE;
const PAPER = "notes/research.2026.11.15.backlog-done-in-code-pass.md";
const GIT_AGENT = "packages/mcp-rks/src/agents/git.mjs";
const GUARD_TEST = "tests/integration/git-agent-rerun-guards.test.mjs";
const REMOVED_LITERAL = "name: 'gh_pr_merge',";
const FIX_STORY = "fix.git-agent-cannot-merge-pull-requests";
const PROMPT_LINE = "- You CANNOT merge a pull request. A person does that on GitHub.";
const GUARD_DESCRIBE = 'describe("the git agent cannot merge a pull request (' + P + FIX_STORY + ')", () => {';
const KEPT_PAIRS = [
  { file: GIT_AGENT, literal: "name: 'gh_pr_create'," },
  { file: GIT_AGENT, literal: "name: 'gh_branch_delete'," },
  { file: GIT_AGENT, literal: "name: 'gh_branches_prune'," },
  { file: "packages/mcp-rks/src/server/preflight.mjs", literal: 'case "base_branch": {' },
  { file: "packages/mcp-rks/src/server/git/git-workflow.mjs", literal: "Use rks_release to promote to production." },
];

const manifest = JSON.parse(readRepo("scripts/backlog-archive-manifest.json"));
const pairKey = (p) => `${p.file} :: ${p.literal}`;

// Every object owning a string literal, nested included, as { file, literal }.
function literalPairs(node, out = []) {
  if (Array.isArray(node)) {
    for (const n of node) literalPairs(n, out);
  } else if (node && typeof node === "object") {
    if (typeof node.literal === "string") out.push({ file: node.file, literal: node.literal });
    for (const v of Object.values(node)) literalPairs(v, out);
  }
  return out;
}

function theEntry() {
  const hits = manifest.doneInCode.filter((e) => e && e.id === ENTRY_ID);
  expect(hits.length).toBe(1);
  return hits[0];
}

// The paper's Verdicts row for ROW_NOTE, parsed the way backlog-done-in-code-pass.test.mjs parses rows.
function verdictRow(text) {
  const start = text.indexOf("## Verdicts");
  expect(start).toBeGreaterThan(-1);
  const rows = [];
  for (const line of text.slice(start).split("\n").slice(1)) {
    if (line.startsWith("## ")) break;
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells[0].replace(/`/g, "") === ROW_NOTE) rows.push({ batch: cells[1], verdict: cells[2], evidence: cells.slice(3).join("|") });
  }
  expect(rows.length).toBe(1);
  return rows[0];
}

function isContained(ev) {
  if (!ev || typeof ev.file !== "string" || typeof ev.literal !== "string" || ev.literal === "") return false;
  const abs = path.join(REPO_ROOT, ev.file);
  return fs.existsSync(abs) && fs.readFileSync(abs, "utf8").includes(ev.literal);
}

describe("git-agent-workflow-rails done-in-code record", () => {
  it("no doneInCode evidence item cites the removed gh_pr_merge literal", () => {
    const pairs = literalPairs(manifest.doneInCode);
    expect(pairs.some((p) => p.literal === "name: 'gh_pr_create',")).toBe(true);
    const stale = pairs.filter((p) => p.literal === REMOVED_LITERAL).map(pairKey);
    expect(stale).toEqual([]);
  });

  it("the entry cites the removal evidence and every literal is in its cited file", () => {
    const e = theEntry();
    const keys = e.evidence.map(pairKey);
    expect(keys).toContain(pairKey({ file: GIT_AGENT, literal: PROMPT_LINE }));
    expect(keys).toContain(pairKey({ file: GUARD_TEST, literal: GUARD_DESCRIBE }));
    const misses = e.evidence.filter((ev) => !isContained(ev)).map(pairKey);
    expect(misses).toEqual([]);
  });

  it("the entry keeps its five other evidence pairs and carries no retiredBy", () => {
    const e = theEntry();
    const keys = new Set(e.evidence.map(pairKey));
    const missing = KEPT_PAIRS.map(pairKey).filter((k) => !keys.has(k));
    expect(missing).toEqual([]);
    expect(e.evidence.length).toBe(KEPT_PAIRS.length + 2);
    expect(Object.prototype.hasOwnProperty.call(e, "retiredBy")).toBe(false);
  });

  it("the entry comment records the retirement and keeps its owner, batch and row", () => {
    const comment = theEntry().$comment;
    expect(typeof comment).toBe("string");
    const required = [FIX_STORY, "bdb289de", "chore.backlog-agents-architecture-done-in-code", "batch 1", "row 7"];
    expect(required.filter((s) => !comment.includes(s))).toEqual([]);
  });

  it("the paper Verdicts row cites every evidence pair of the entry and no gh_pr_merge", () => {
    const row = verdictRow(readRepo(PAPER));
    expect(row.batch).toBe("1 (row 7)");
    expect(row.verdict).toBe("done");
    const uncited = theEntry().evidence.map(pairKey).filter((k) => !row.evidence.includes(k));
    expect(uncited).toEqual([]);
    expect(row.evidence.includes(REMOVED_LITERAL)).toBe(false);
  });
});
