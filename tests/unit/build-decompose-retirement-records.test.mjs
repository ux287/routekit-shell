import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";

// backlog.fix.records-consistent-with-build-decompose-retirement
// After backlog.feat.governor-state-machine-p3 (D-4) retired Build-time decomposition, every
// doneInCode evidence literal in the archive manifest must still be true of the current tree, and
// each entry whose evidence p3 broke must record the retirement instead of asserting retired code.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const P3 = "backlog.feat.governor-state-machine-p3";
const P3_WITNESS = "tests/unit/build-time-decompose-retired.test.mjs";
const REMAINING = "chore.backlog-done-in-code-remaining-namespaces";
const AGENTS_ARCH = "chore.backlog-agents-architecture-done-in-code";

const cache = new Map();
function textOf(rel) {
  if (!cache.has(rel)) {
    const abs = path.join(ROOT, rel);
    cache.set(rel, fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, "utf8") : null);
  }
  return cache.get(rel);
}

const manifest = JSON.parse(textOf("scripts/backlog-archive-manifest.json"));
const byId = (id) => manifest.doneInCode.find((e) => e.id === id);
const retiredEntries = () => manifest.doneInCode.filter((e) => e.retiredBy === P3);

// Measured at @495593cd0 with rks_exhaustive_search: each entry below held at least one evidence
// literal that p3 removed from its file. owner and batch are the entry's $comment owner and batch.
const BROKEN_BY_P3 = {
  "backlog.feat.refine-child-decomp-human-gate": { owner: REMAINING, batch: 3 },
  "backlog.fix.auto-decompose-on-scope.child-1": { owner: AGENTS_ARCH, batch: 2 },
  "backlog.feat.build-governor-semantic-slugs": { owner: REMAINING, batch: 3 },
  "backlog.feat.decomp-naming.independent-value-gate": { owner: REMAINING, batch: 3 },
  "backlog.feat.refine-child-decomp-1signal-fix": { owner: REMAINING, batch: 3 },
  "backlog.fix.auto-decompose-on-scope.child-2": { owner: REMAINING, batch: 4 },
  "backlog.bug.decompose-inherits-create-op": { owner: REMAINING, batch: 5 },
};

// Genuinely retired by p3, owned by backlog.chore.backlog-kept-notes-evidence-triage. Their $comment
// carries no batch number, so they are pinned by id only.
const RETIRED_KEPT_NOTES = [
  "backlog.fix.decompose-orphaned-tests-false-clean",
  "backlog.fix.refine-decompose-slug-read-test-brittle-window",
];
// p3 only reworded a line these entries' evidence cited. The feature is still in code, so no retiredBy.
const REWORDED_NOT_RETIRED = [
  "backlog.feat.refine-apply-resets-phase-to-arch-approved",
  "backlog.fix.build-governor-refinement-required-replan-loop",
];
const RETIRED_IDS = [...Object.keys(BROKEN_BY_P3), ...RETIRED_KEPT_NOTES];

// Pre-retirement evidence literals of those entries, each measured absent from its file at @495593cd0.
// None may come back as replacement evidence.
const PRE_RETIREMENT_LITERALS = [
  "'refine.decompose_suggested': 'decompose-gated',",
  "analysis.decomposeSuggested = true;",
  "describe('refine child decomp human gate — governor-state.mjs', () => {",
  "Do NOT retry exec. rks_refine_apply will decompose the story and return",
  "If suggestions include type \"decompose\", call rks_refine_apply immediately.",
  "if (type === \"decompose\") {",
  "{ slug: \"form-shell\", title: \"Form shell and layout\" },",
  "describe(\"governor-build.md — decompose data.children slug instruction\", () => {",
  "error: \"independent_value_gate\",",
  "if (childDef && childDef.independentValue === false) {",
  "describe(\"decompose — independent-value gate\", () => {",
  "// Child stories: never trigger auto-decomp regardless of signal count.",
  "Decompose check (BEFORE retry):** If refine returns ANY suggestion with",
  "it(\"decompose takes priority over other suggestion types in mixed list\"",
  "it(\"refine_apply processes decompose suggestion and returns decomposed children\"",
  "if (t.op === 'create' && fsSync.existsSync(path.join(projectRoot, t.path))) {",
  "// Override op:create → op:edit for targets that already exist on disk",
  "op:create target that exists on disk becomes op:edit in child story",
  "override applies to every child in the decomposed set, not just the first",
];

const RETIRED_SYMBOLS = [
  "decomposeSuggested",
  "decompose-gated",
  "child_active",
  "childQueue",
  "isValidKebabSlug",
  "deriveSlugFromACs",
  "autoCommitChildNotes",
  "refine.decompose_suggested",
  "type === \"decompose\"",
  "type === 'decompose'",
];
const SCAN_ROOTS = ["packages", ".rks/prompts", "templates"];
// Dependencies are always skipped. A directory named dist is skipped only when git ignores it
// (local build output), so a tracked source directory named dist is still scanned, and the
// result does not depend on a local build. Any git failure, including a timeout, reads as
// "not ignored": the directory is scanned. gitRoot is the repository the check runs in.
const SKIP_DIRS = new Set(["node_modules"]);
const GIT_TIMEOUT_MS = 15_000;
function isGitIgnoredDir(abs, gitRoot) {
  try {
    execFileSync("git", ["check-ignore", "-q", abs], { cwd: gitRoot, stdio: "ignore", timeout: GIT_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}
function skipDir(e, abs, gitRoot) {
  if (SKIP_DIRS.has(e.name)) return true;
  return e.name === "dist" && isGitIgnoredDir(abs, gitRoot);
}

function evidenceFound(entry) {
  return Array.isArray(entry.evidence) && entry.evidence.length > 0 && entry.evidence.every((ev) => {
    if (!ev || typeof ev.file !== "string" || typeof ev.literal !== "string" || ev.literal.length === 0) return false;
    const text = textOf(ev.file);
    return text !== null && text.includes(ev.literal);
  });
}

// Every { file, literal } pair anywhere under doneInCode, attributed to the nearest enclosing id.
function evidencePairs(node, owner, out = []) {
  if (Array.isArray(node)) {
    for (const n of node) evidencePairs(n, owner, out);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  const id = typeof node.id === "string" ? node.id : owner;
  if (typeof node.file === "string" && typeof node.literal === "string") out.push({ id, file: node.file, literal: node.literal });
  for (const v of Object.values(node)) evidencePairs(v, id, out);
  return out;
}

function walk(dir, gitRoot = ROOT) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory() && skipDir(e, path.join(dir, e.name), gitRoot)) return [];
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p, gitRoot);
    return e.isFile() ? [p] : [];
  });
}

describe("retired-symbol scan walk, git-aware dist skip", () => {
  // Fixture repo outside the working tree (tests/helpers/tmp.mjs). Its .gitignore mirrors the
  // repo's dist/ rule. One dist holds a force-added (tracked) file; the other is plain build output.
  let fixture = null;
  function fixtureRepo() {
    if (fixture) return fixture;
    const dir = initGitRepo(makeTempDir("retirement-walk"));
    writeFile(path.join(dir, ".gitignore"), "dist/\n");
    writeFile(path.join(dir, "pkg", "src", "main.mjs"), "export const a = 1;\n");
    writeFile(path.join(dir, "pkg", "tracked", "dist", "kept.mjs"), "export const b = 2;\n");
    writeFile(path.join(dir, "pkg", "built", "dist", "out.mjs"), "export const c = 3;\n");
    writeFile(path.join(dir, "pkg", "node_modules", "dep", "index.mjs"), "export const d = 4;\n");
    const add = spawnSync("git", ["add", "-f", "pkg/tracked/dist/kept.mjs"], { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (add.status !== 0) throw new Error(`fixture git add failed (status ${add.status}): ${add.stderr || add.error}`);
    fixture = dir;
    return fixture;
  }
  const scanned = (gitRoot) => walk(path.join(fixtureRepo(), "pkg"), gitRoot).map((f) => path.relative(fixtureRepo(), f));

  afterAll(() => {
    if (fixture) fs.rmSync(fixture, { recursive: true, force: true });
  });

  it("walks a dist directory that holds a tracked file", () => {
    const files = scanned(fixtureRepo());
    expect(files).toContain(path.join("pkg", "src", "main.mjs"));
    expect(files).toContain(path.join("pkg", "tracked", "dist", "kept.mjs"));
  });

  it("does not walk a gitignored dist directory", () => {
    const files = scanned(fixtureRepo());
    expect(files).toContain(path.join("pkg", "src", "main.mjs"));
    expect(files).not.toContain(path.join("pkg", "built", "dist", "out.mjs"));
  });

  it("skips node_modules by name", () => {
    const files = scanned(fixtureRepo());
    expect(files).toContain(path.join("pkg", "src", "main.mjs"));
    expect(files.filter((f) => f.split(path.sep).includes("node_modules"))).toEqual([]);
  });

  it("walks a dist directory when git cannot answer the ignore check", () => {
    const files = scanned(path.join(fixtureRepo(), "no-such-dir"));
    expect(files).toContain(path.join("pkg", "built", "dist", "out.mjs"));
    expect(files).toContain(path.join("pkg", "tracked", "dist", "kept.mjs"));
  });
});

describe("build-decompose retirement records", () => {
  it("every doneInCode evidence literal, nested included, is contained in its cited file", () => {
    const pairs = evidencePairs(manifest.doneInCode, null);
    expect(pairs.length).toBeGreaterThan(0);
    const misses = pairs
      .filter((p) => p.literal.length === 0 || textOf(p.file) === null || !textOf(p.file).includes(p.literal))
      .map((p) => `${p.id} ${p.file} :: ${p.literal}`);
    expect(misses).toEqual([]);
  });

  it("each entry measured broken by p3 carries retiredBy p3", () => {
    expect(Object.keys(BROKEN_BY_P3).length).toBe(7);
    const failures = [];
    for (const id of Object.keys(BROKEN_BY_P3)) {
      const e = byId(id);
      if (!e) failures.push(`${id}: entry not found`);
      else if (e.retiredBy !== P3) failures.push(`${id}: retiredBy is ${String(e.retiredBy)}`);
    }
    expect(failures).toEqual([]);
  });

  it("each retired entry names p3 in $comment, and each of the seven keeps its owner story and batch", () => {
    const retired = retiredEntries();
    expect(retired.length).toBeGreaterThan(0);
    for (const e of retired) {
      expect(typeof e.$comment === "string" && e.$comment.includes(P3), e.id).toBe(true);
      expect(Array.isArray(e.evidence) && e.evidence.length > 0, e.id).toBe(true);
    }
    // Owner and batch are checked only for the seven measured entries. A further p3-broken entry
    // (e.g. one owned by backlog.chore.backlog-kept-notes-evidence-triage) keeps its original
    // $comment text, which may carry no batch number; no batch is invented for it.
    for (const [id, { owner, batch }] of Object.entries(BROKEN_BY_P3)) {
      const e = byId(id);
      expect(e.$comment.includes(owner), id).toBe(true);
      const m = /\bbatch (\d+)\b/.exec(e.$comment);
      expect(m && Number(m[1]), id).toBe(batch);
    }
  });

  it("each retired entry reuses no pre-retirement literal and cites a test file that attests the retirement", () => {
    const retired = retiredEntries();
    expect(retired.length).toBeGreaterThan(0);
    for (const e of retired) {
      for (const ev of e.evidence) expect(PRE_RETIREMENT_LITERALS.includes(ev.literal), `${e.id} :: ${ev.literal}`).toBe(false);
      const attests = e.evidence.some((ev) =>
        typeof ev.file === "string" && ev.file.startsWith("tests/") && textOf(ev.file) !== null &&
        (ev.file === P3_WITNESS || textOf(ev.file).includes(P3)));
      expect(attests, e.id).toBe(true);
    }
  });

  it("refine-child-decomp-human-gate passes evidenceFound containment", () => {
    const e = byId("backlog.feat.refine-child-decomp-human-gate");
    expect(e).toBeDefined();
    expect(evidenceFound(e)).toBe(true);
  });

  it("the two reworded kept-notes-triage entries carry no retiredBy and no retiredBy claim in $comment", () => {
    expect(REWORDED_NOT_RETIRED.length).toBe(2);
    const failures = [];
    for (const id of REWORDED_NOT_RETIRED) {
      const e = byId(id);
      if (!e) {
        failures.push(`${id}: entry not found`);
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(e, "retiredBy")) failures.push(`${id}: has retiredBy`);
      if (typeof e.$comment === "string" && e.$comment.includes("retiredBy records only that p3 changed this evidence")) {
        failures.push(`${id}: $comment still claims retiredBy`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("every retiredBy p3 entry names Retired by p3 in its $comment", () => {
    const retired = retiredEntries();
    expect(retired.length).toBeGreaterThan(0);
    const unnamed = retired
      .filter((e) => typeof e.$comment !== "string" || !e.$comment.includes(`Retired by ${P3}`))
      .map((e) => e.id);
    expect(unnamed).toEqual([]);
  });

  it("the retiredBy p3 id set equals exactly the nine retired ids", () => {
    expect(RETIRED_IDS.length).toBe(9);
    expect(retiredEntries().map((e) => e.id).sort()).toEqual([...RETIRED_IDS].sort());
  });

  it("every scan root contributes at least one scanned file, and build output is skipped", () => {
    expect(SCAN_ROOTS).toEqual(["packages", ".rks/prompts", "templates"]);
    const emptyRoots = SCAN_ROOTS.filter((r) => walk(path.join(ROOT, r)).length === 0);
    expect(emptyRoots).toEqual([]);
    const files = SCAN_ROOTS.flatMap((r) => walk(path.join(ROOT, r)));
    const underSkipped = files.filter((f) => path.relative(ROOT, f).split(path.sep).some((seg) => SKIP_DIRS.has(seg)));
    expect(underSkipped).toEqual([]);
  });

  it("no retired Build-time decomposition symbol is reintroduced in packages, .rks/prompts or templates", () => {
    const files = SCAN_ROOTS.flatMap((r) => walk(path.join(ROOT, r)));
    // Positive control: the scan reaches the prompt directory, which sits under a dot-directory.
    expect(files.some((f) => f.endsWith(path.join(".rks", "prompts", "governor-build.md")))).toBe(true);
    const hits = [];
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      for (const s of RETIRED_SYMBOLS) if (text.includes(s)) hits.push(`${path.relative(ROOT, f)} :: ${s}`);
    }
    expect(hits).toEqual([]);
  });
});
