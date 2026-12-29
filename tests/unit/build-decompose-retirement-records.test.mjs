import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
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
// Every git process this file spawns directly reads no user-level config: HOME, USERPROFILE and
// XDG_CONFIG_HOME point at a throwaway directory under os.tmpdir(), set after the process.env spread.
const GIT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "retirement-git-home-"));
fs.mkdirSync(path.join(GIT_HOME, ".config"), { recursive: true });
const GIT_ENV = { ...process.env, HOME: GIT_HOME, USERPROFILE: GIT_HOME, XDG_CONFIG_HOME: path.join(GIT_HOME, ".config") };
afterAll(() => fs.rmSync(GIT_HOME, { recursive: true, force: true }));
function isGitIgnoredDir(abs, gitRoot) {
  try {
    execFileSync("git", ["check-ignore", "-q", abs], { cwd: gitRoot, stdio: "ignore", env: GIT_ENV, timeout: GIT_TIMEOUT_MS });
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

// Fail-closed check of every evidence item under doneInCode (backlog.fix.done-in-code-evidence-check-fails-closed).
// An evidence item is every element of an `evidence` array, at any depth, and every object that owns a
// `file` or `literal` key. Each must carry a non-empty string file and a non-empty string literal, its
// file must stay inside root, and readFile(<abs path>) must return text containing the literal; anything
// else is a miss. A cited file that is absolute, has a .. segment or resolves outside root is a miss and
// is never passed to readFile. Every top-level entry must carry a non-empty evidence array and contribute
// at least one checkable pair. Each miss begins with the nearest enclosing string id and contains " :: ".
function checkDoneInCodeEvidence(doneInCode, root, readFile) {
  const misses = [];
  let entriesChecked = 0;
  let pairsChecked = 0;
  const show = (v) => (typeof v === "string" && v.length > 0 ? v : `<invalid: ${JSON.stringify(v) ?? "missing"}>`);
  const outsideRoot = (file) => {
    if (path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) return true;
    const rel = path.relative(root, path.resolve(root, file));
    return rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  };
  function checkItem(item, id) {
    const isObj = item !== null && typeof item === "object" && !Array.isArray(item);
    const file = isObj ? item.file : undefined;
    const literal = isObj ? item.literal : undefined;
    const head = `${id} ${show(file)} :: ${show(literal)}`;
    if (typeof file !== "string" || file.length === 0 || typeof literal !== "string" || literal.length === 0) {
      misses.push(`${head} (malformed evidence item)`);
      return;
    }
    if (outsideRoot(file)) {
      misses.push(`${head} (cited file is outside the root; not read)`);
      return;
    }
    pairsChecked += 1;
    const text = readFile(path.resolve(root, file));
    if (typeof text !== "string" || !text.includes(literal)) misses.push(head);
  }
  function visit(node, id, isEvidenceItem) {
    const isObj = node !== null && typeof node === "object" && !Array.isArray(node);
    if (isEvidenceItem && !isObj) {
      checkItem(node, id);
      return;
    }
    if (Array.isArray(node)) {
      for (const n of node) visit(n, id, false);
      return;
    }
    if (!isObj) return;
    const ownId = typeof node.id === "string" && node.id.length > 0 ? node.id : id;
    const owns = (k) => Object.prototype.hasOwnProperty.call(node, k);
    if (isEvidenceItem || owns("file") || owns("literal")) checkItem(node, ownId);
    for (const [k, v] of Object.entries(node)) {
      if (k === "evidence" && Array.isArray(v)) for (const item of v) visit(item, ownId, true);
      else visit(v, ownId, false);
    }
  }
  if (!Array.isArray(doneInCode)) return { misses: ["<doneInCode> :: is not an array"], entriesChecked, pairsChecked };
  doneInCode.forEach((entry, i) => {
    entriesChecked += 1;
    const isObj = entry !== null && typeof entry === "object" && !Array.isArray(entry);
    const hasId = isObj && typeof entry.id === "string" && entry.id.length > 0;
    const id = hasId ? entry.id : `<doneInCode[${i}]>`;
    if (!hasId) misses.push(`${id} :: entry has no id`);
    const before = pairsChecked;
    visit(entry, id, false);
    const evidence = isObj ? entry.evidence : undefined;
    if (!Array.isArray(evidence) || evidence.length === 0 || pairsChecked === before) misses.push(`${id} :: no checkable evidence pair`);
  });
  return { misses, entriesChecked, pairsChecked };
}

// Default reader for checkDoneInCodeEvidence: a regular file's text only when its real path (symlinks
// resolved) lies inside root's real path, otherwise null. Cached per reader, not per module.
function repoReader(root) {
  const realRoot = fs.realpathSync(root);
  const cache = new Map();
  return (abs) => {
    if (!cache.has(abs)) {
      let text = null;
      try {
        const real = fs.realpathSync(abs);
        const rel = path.relative(realRoot, real);
        const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
        if (inside && fs.statSync(real).isFile()) text = fs.readFileSync(real, "utf8");
      } catch {
        text = null;
      }
      cache.set(abs, text);
    }
    return cache.get(abs);
  };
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
    const add = spawnSync("git", ["add", "-f", "pkg/tracked/dist/kept.mjs"], { cwd: dir, encoding: "utf8", env: GIT_ENV, timeout: GIT_TIMEOUT_MS });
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

describe("doneInCode evidence check fails closed (fixture manifest)", () => {
  // Fixture root under os.tmpdir(): root/src/a.txt holds "alpha beta"; outside.txt sits beside root,
  // outside it, and holds the literal the escape cases cite.
  let base = null;
  function fixtureRoot() {
    if (!base) {
      base = fs.mkdtempSync(path.join(os.tmpdir(), "done-in-code-fixture-"));
      fs.mkdirSync(path.join(base, "root", "src"), { recursive: true });
      fs.mkdirSync(path.join(base, "root", "sub"), { recursive: true });
      fs.writeFileSync(path.join(base, "root", "src", "a.txt"), "alpha beta\n");
      fs.writeFileSync(path.join(base, "outside.txt"), "outside-only literal\n");
    }
    return path.join(base, "root");
  }
  const GOOD = { file: "src/a.txt", literal: "alpha" };
  const run = (doneInCode) => checkDoneInCodeEvidence(doneInCode, fixtureRoot(), repoReader(fixtureRoot()));
  const missesNaming = (misses, ids) => ids.map((id) => misses.filter((m) => m.startsWith(`${id} `) && m.includes(" :: ")).length);

  afterAll(() => {
    if (base) fs.rmSync(base, { recursive: true, force: true });
  });

  it("an evidence item with a missing, non-string or empty file is a miss naming its entry id", () => {
    const bad = [{ literal: "alpha" }, { file: null, literal: "alpha" }, { file: 7, literal: "alpha" }, { file: "", literal: "alpha" }];
    const doneInCode = bad.map((item, i) => ({ id: `bad-file-${i}`, evidence: [GOOD, item] }));
    const { misses, entriesChecked } = run(doneInCode);
    expect(entriesChecked).toBe(4);
    expect(missesNaming(misses, doneInCode.map((e) => e.id))).toEqual([1, 1, 1, 1]);
    expect(misses.length).toBe(4);
  });

  it("an evidence item with a missing, non-string or empty literal is a miss naming its entry id", () => {
    const bad = [{ file: "src/a.txt" }, { file: "src/a.txt", literal: null }, { file: "src/a.txt", literal: 7 }, { file: "src/a.txt", literal: "" }];
    const doneInCode = bad.map((item, i) => ({ id: `bad-literal-${i}`, evidence: [GOOD, item] }));
    const { misses, entriesChecked } = run(doneInCode);
    expect(entriesChecked).toBe(4);
    expect(missesNaming(misses, doneInCode.map((e) => e.id))).toEqual([1, 1, 1, 1]);
    expect(misses.length).toBe(4);
  });

  it("a doneInCode entry with no checkable pair is a miss naming its entry id", () => {
    const doneInCode = [{ id: "no-evidence" }, { id: "empty-evidence", evidence: [] }, { id: "string-evidence", evidence: "src/a.txt" }];
    const { misses, entriesChecked } = run(doneInCode);
    expect(entriesChecked).toBe(3);
    expect(missesNaming(misses, doneInCode.map((e) => e.id))).toEqual([1, 1, 1]);
    expect(misses.length).toBe(3);
  });

  it("a cited file that is absolute, has a .. segment, or resolves outside the root is a miss and is not read", () => {
    const root = fixtureRoot();
    const outside = path.join(base, "outside.txt");
    expect(fs.readFileSync(outside, "utf8").includes("outside-only literal")).toBe(true);
    const inner = repoReader(root);
    const read = [];
    const recording = (abs) => {
      read.push(abs);
      return inner(abs);
    };
    const escapes = [outside, "../outside.txt", "sub/../../outside.txt"];
    const doneInCode = [{ id: "escape", evidence: [GOOD, ...escapes.map((file) => ({ file, literal: "outside-only literal" }))] }];
    const { misses, pairsChecked } = checkDoneInCodeEvidence(doneInCode, root, recording);
    expect(escapes.map((f) => misses.filter((m) => m.startsWith(`escape ${f} :: `)).length)).toEqual([1, 1, 1]);
    expect(misses.length).toBe(3);
    expect(read.filter((p) => p.endsWith("outside.txt"))).toEqual([]);
    expect(read).toEqual([path.join(root, "src", "a.txt")]);
    expect(pairsChecked).toBe(1);
  });

  it("a well-formed pair whose literal is absent from its cited file is a miss, and a contained literal is not", () => {
    const doneInCode = [
      { id: "absent", evidence: [{ file: "src/a.txt", literal: "gamma" }] },
      { id: "present", evidence: [{ file: "src/a.txt", literal: "beta" }] },
    ];
    const { misses, entriesChecked, pairsChecked } = run(doneInCode);
    expect(entriesChecked).toBe(2);
    expect(pairsChecked).toBe(2);
    expect(misses).toEqual(["absent src/a.txt :: gamma"]);
  });

  it("a malformed nested evidence item is a miss attributed to the nearest enclosing id", () => {
    const doneInCode = [{ id: "outer", evidence: [GOOD], nested: { id: "inner", evidence: [GOOD, { file: "src/a.txt" }] } }];
    const { misses, entriesChecked } = run(doneInCode);
    expect(entriesChecked).toBe(1);
    expect(misses.length).toBe(1);
    expect(misses.filter((m) => m.startsWith("inner ") && m.includes(" :: ")).length).toBe(1);
    expect(misses.filter((m) => m.startsWith("outer ")).length).toBe(0);
  });

  it("a doneInCode entry without a non-empty string id is a miss, and its evidence is still checked", () => {
    const doneInCode = [{ evidence: [GOOD] }, { id: 7, evidence: [GOOD] }, { id: "", evidence: [GOOD, { file: "src/a.txt", literal: "gamma" }] }];
    const { misses, entriesChecked, pairsChecked } = run(doneInCode);
    expect(entriesChecked).toBe(3);
    expect(pairsChecked).toBe(4);
    expect(misses).toEqual([
      "<doneInCode[0]> :: entry has no id",
      "<doneInCode[1]> :: entry has no id",
      "<doneInCode[2]> :: entry has no id",
      "<doneInCode[2]> src/a.txt :: gamma",
    ]);
  });

  it("the default reader returns null for an in-root symlink to a file outside the root, so evidence cited through it is a miss", () => {
    const root = fixtureRoot();
    const outside = path.join(base, "outside.txt");
    const link = path.join(root, "src", "link.txt");
    if (!fs.existsSync(link)) fs.symlinkSync(outside, link);
    // Positive control: the literal is reachable through the link by a plain read.
    expect(fs.readFileSync(link, "utf8").includes("outside-only literal")).toBe(true);
    const reader = repoReader(root);
    const cases = [path.join(root, "src", "a.txt"), link, path.join(root, "src", "missing.txt"), path.join(root, "src")];
    const results = cases.map((abs) => reader(abs));
    expect(results.length).toBe(4);
    expect(results).toEqual(["alpha beta\n", null, null, null]);
    const doneInCode = [{ id: "via-link", evidence: [GOOD, { file: "src/link.txt", literal: "outside-only literal" }] }];
    const { misses, entriesChecked, pairsChecked } = run(doneInCode);
    expect(entriesChecked).toBe(1);
    expect(pairsChecked).toBe(2);
    expect(misses).toEqual(["via-link src/link.txt :: outside-only literal"]);
  });
});

describe("build-decompose retirement records", () => {
  it("every doneInCode evidence literal, nested included, is contained in its cited file", () => {
    expect(Array.isArray(manifest.doneInCode)).toBe(true);
    const { misses, entriesChecked, pairsChecked } = checkDoneInCodeEvidence(manifest.doneInCode, ROOT, repoReader(ROOT));
    expect(entriesChecked).toBeGreaterThan(0);
    expect(entriesChecked).toBe(manifest.doneInCode.length);
    expect(pairsChecked).toBeGreaterThan(0);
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
