/**
 * backlog.fix.gate-excerpts-withhold-protected-paths
 *
 * Every fixture is a made-up file in a temp directory under os.tmpdir(); every secret-shaped value is a
 * synthetic sentinel. HOME, USERPROFILE and XDG_CONFIG_HOME point at a temp directory for the whole file.
 * No real .env, ~/.ssh or /etc/routekit file is read. No subprocess is spawned.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contentEgressDecision } from "../../packages/mcp-rks/src/shared/content-egress-policy.mjs";
import {
  patternExistsInFile,
  validateSearchReplacePatterns as validatePlanSearchReplace,
  autoCorrectSearchPatterns,
} from "../../packages/mcp-rks/src/validation/search-replace.mjs";
import { validateSearchReplacePatterns as validatePlannerSearchReplace } from "../../packages/mcp-rks/src/llm/planner.mjs";
import { quoteIsInFile, guardCheckIssue, checkArchGuardReview } from "../../packages/mcp-rks/src/shared/guard-review-store.mjs";
import { runPlanReadyTool, findAuthoredEditOverlapIssues } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { runRefineApplyTool, runRefineTool } from "../../packages/mcp-rks/src/server/refine.mjs";
import { buildPlannerNoteText } from "../../packages/mcp-rks/src/shared/planner-note.mjs";
import { ARCH_SUBJECT_VERSION, noteSubjectDigest, storyChangedSinceArch } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";

// Records every child_process spawnSync call and passes it through unchanged, so a case can show that
// plan_ready runs no git show for a protected file or for its planner-note history.
const gitCalls = vi.hoisted(() => []);
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const recordingSpawnSync = (...args) => {
    gitCalls.push(args);
    return actual.spawnSync(...args);
  };
  return { ...actual, default: { ...actual, spawnSync: recordingSpawnSync }, spawnSync: recordingSpawnSync };
});

// The guard check of a routekit-kind fixture loads the guard signer trust anchor, a system file. This
// file never reads it: loadTrustAnchor throws a synthetic error, which the guard check keeps as a reason.
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadTrustAnchor: () => {
      throw new Error("synthetic: no trust anchor is read in this test");
    },
  };
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SENTINEL = "QA_SYNTHETIC_SENTINEL_9d41";
const ORDINARY_SENTINEL = "QA_ORDINARY_MARKER_51ab";
const PROTECTED = "secrets/app.mjs";
const ORDINARY = "src/app.mjs";
const FENCE3 = "`".repeat(3);
// Fixture frontmatter keys of an ARCH approval, built by name so this file holds no frontmatter-shaped line.
const SUBJECT_KEY = ["arch", "subject"].join("_");
const SUBJECT_VERSION_KEY = ["arch", "subject", "version"].join("_");
// The marker is on line 1 (the first-five-lines branches), in the first export line (anchor
// extraction) and on the anchorWord line (the best-match window branch).
const fileText = (marker) => [
  `// ${marker}`,
  `export function handle${marker}(req) {`,
  `  const anchorWord = "${marker}";`,
  "  return anchorWord;",
  "}",
  "",
].join("\n");
const BRANCH_SEARCHES = Object.freeze({
  noToken: "x = y;",
  noScoringLine: "qqzzxx_absent_token();",
  bestWindow: "anchorWord(missingCall);",
});

const savedEnv = {};
const createdDirs = [];

beforeAll(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-egress-home-"));
  createdDirs.push(home);
  for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"]) {
    savedEnv[key] = process.env[key];
    process.env[key] = home;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-egress-"));
  createdDirs.push(dir);
  return dir;
}

function put(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, "utf8");
  return abs;
}

const decide = (root, rel) => contentEgressDecision(root, rel);
const reasonsOf = (root, names) => names.map((n) => [n, decide(root, n).allowed, decide(root, n).reason]);
const admittedOf = (root, names) => names.filter((n) => decide(root, n).allowed !== false);

function representativeFor(glob) {
  let p = glob;
  if (p.startsWith("**/")) p = "a/" + p.slice(3);
  if (p.endsWith("/**")) p = p.slice(0, -3) + "/x.txt";
  return p.split("*").join("x");
}

const STORY = "backlog.fix.qa-egress-plan-ready-fixture";

function planReadyProject(target, marker, search) {
  const root = makeRoot();
  put(root, target, fileText(marker));
  put(root, path.join("notes", `${STORY}.md`), [
    "---",
    `id: "${STORY}"`,
    "phase: \"arch-approved\"",
    "testExempt: true",
    "targetFiles:",
    `  - path: "${target}"`,
    "    op: \"edit\"",
    "---",
    "",
    "## Problem",
    "",
    "Probe.",
    "",
    `### ${target}`,
    "",
    "@@SEARCH",
    search,
    "@@REPLACE",
    `${search} // changed`,
    "@@END",
    "",
  ].join("\n"));
  return root;
}

const RID = "backlog.fix.qa-egress-refine-fixture";

function noteText(fields, body) {
  const lines = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    if (key === "targetFiles") {
      lines.push("targetFiles:");
      for (const t of value) lines.push(`  - path: "${t.path}"`, `    op: "${t.op}"`);
    } else if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const v of value) lines.push(`  - ${JSON.stringify(v)}`);
    } else {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  lines.push("---", "", body);
  return lines.join("\n");
}

function refineProject({ approved, protectedText = fileText(SENTINEL), body = "## Problem\n\nProbe.\n" }) {
  const root = makeRoot();
  put(root, PROTECTED, protectedText);
  put(root, ORDINARY, fileText(ORDINARY_SENTINEL));
  const base = {
    id: RID,
    title: "Egress fixture",
    status: "not-implemented",
    phase: approved ? "arch-approved" : "ready",
    targetFiles: [{ path: PROTECTED, op: "edit" }, { path: ORDINARY, op: "edit" }],
    testRequirements: ["one"],
  };
  let fields = base;
  if (approved) {
    const unsigned = { ...base, [["arch", "verdict"].join("_")]: "approved" };
    fields = {
      ...unsigned,
      [SUBJECT_KEY]: noteSubjectDigest(parseFrontmatter(noteText(unsigned, body))),
      [SUBJECT_VERSION_KEY]: String(ARCH_SUBJECT_VERSION),
    };
  }
  const notePath = put(root, path.join("notes", `${RID}.md`), noteText(fields, body));
  return { root, notePath, plannerPath: path.join(root, "notes", `${RID}.planner-note.md`) };
}

const apply = (fixture, refinements) =>
  runRefineApplyTool({ projectRoot: fixture.root, problemId: RID, projectId: "p", refinements });

/** Texts (response, story note, planner note) that carry the protected file's sentinel. */
function leakedTexts(fixture, result) {
  const story = fs.readFileSync(fixture.notePath, "utf8");
  const planner = fs.existsSync(fixture.plannerPath) ? fs.readFileSync(fixture.plannerPath, "utf8") : "";
  return [["response", JSON.stringify(result ?? null)], ["story", story], ["planner", planner]]
    .filter(([, text]) => text.includes(SENTINEL))
    .map(([name]) => name);
}

const openedProtected = (spy) =>
  spy.mock.calls.filter((args) => String(args[0]).endsWith(path.join("secrets", "app.mjs"))).length;

const ANCHOR_TYPES = ["add_search_pattern", "verify_search_patterns", "fix_search_pattern"];

describe("contentEgressDecision — rules", () => {
  it("refuses one representative path per protected rule, in mixed case, with the rule's reason", () => {
    const root = makeRoot();
    const cases = [
      [".mcp.json", "protected_basename"], ["a/.MCP.json", "protected_basename"],
      [".npmrc", "protected_basename"], ["a/.NpmRc", "protected_basename"],
      [".pypirc", "protected_basename"], ["a/.PYPIRC", "protected_basename"],
      [".env", "protected_basename"], ["a/.Env.local", "protected_basename"], [".env.example", "protected_basename"],
      [".dev.vars", "protected_basename"], ["a/.DEV.VARS.prod", "protected_basename"],
      ["credentials", "protected_basename"], ["a/Credentials.txt", "protected_basename"],
      ["a/k.pem", "protected_extension"], ["a/K.PEM", "protected_extension"],
      ["a/k.key", "protected_extension"], ["a/k.Key", "protected_extension"],
      ["secrets/x.txt", "protected_directory"], ["a/SECRETS/x.txt", "protected_directory"],
      ["a/credentials/x.txt", "protected_directory"], [".aws/config", "protected_directory"],
      ["a/.AWS/x", "protected_directory"], [".ssh/id", "protected_directory"], ["a/.Ssh/x", "protected_directory"],
      ["config/database.yml", "protected_path"], ["a/Config/Database.YML", "protected_path"],
      ["config/credentials.json", "protected_basename"],
    ];
    const got = reasonsOf(root, cases.map(([n]) => n));
    expect(got).toEqual(cases.map(([n, reason]) => [n, false, reason]));
  });

  it("refuses a representative path for every Read deny entry in .claude/settings.json, in both cases", () => {
    const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", "settings.json"), "utf8"));
    const readGlobs = settings.permissions.deny
      .map((entry) => /^Read\((.+)\)$/.exec(entry))
      .filter(Boolean)
      .map((m) => m[1]);
    const root = makeRoot();
    const paths = readGlobs.flatMap((glob) => [representativeFor(glob), representativeFor(glob).toUpperCase()]);
    expect(readGlobs.length).toBeGreaterThan(0);
    expect(paths.length).toBe(readGlobs.length * 2);
    expect(admittedOf(root, paths)).toEqual([]);
  });

  it("refuses absolute, escaping, empty and non-string inputs", () => {
    const root = makeRoot();
    const decisions = [
      decide(root, path.join(root, "src", "a.js")),
      decide(root, "../outside"),
      decide(root, ""),
      decide(root, 42),
      decide(root, null),
      decide("", "src/a.js"),
      decide(undefined, "src/a.js"),
    ];
    expect(decisions.map((d) => d.allowed)).toEqual([false, false, false, false, false, false, false]);
    expect(decisions.map((d) => d.reason)).toEqual([
      "absolute_path", "outside_project_root", "invalid_path", "invalid_path", "invalid_path",
      "no_project_root", "no_project_root",
    ]);
  });

  it("refuses a symlink that leaves the root and an ordinary-named symlink to a protected file", () => {
    const root = makeRoot();
    const outside = makeRoot();
    put(outside, "plain.txt", "outside\n");
    put(root, "secrets/token.txt", `${SENTINEL}\n`);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.symlinkSync(path.join(outside, "plain.txt"), path.join(root, "src", "escape.txt"));
    fs.symlinkSync(path.join(root, "secrets", "token.txt"), path.join(root, "src", "ordinary.txt"));
    const escape = decide(root, "src/escape.txt");
    const disguised = decide(root, "src/ordinary.txt");
    expect([escape.allowed, escape.reason]).toEqual([false, "outside_project_root"]);
    expect([disguised.allowed, disguised.reason]).toEqual([false, "protected_directory"]);
  });

  it("refuses on a realpath failure other than ENOENT and on a throw inside the classifier", () => {
    const root = makeRoot();
    put(root, "src/a.js", "export const a = 1;\n");
    fs.symlinkSync("a.js", path.join(root, "src", "link.js"));
    const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(() => {
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    });
    const denied = decide(root, "src/a.js");
    lstat.mockRestore();
    vi.spyOn(fs, "readlinkSync").mockImplementation(() => {
      throw new Error("synthetic classifier failure");
    });
    const thrown = decide(root, "src/link.js");
    expect([denied.allowed, denied.reason]).toEqual([false, "realpath_failed"]);
    expect([thrown.allowed, thrown.reason]).toEqual([false, "classification_failed"]);
  });

  it("reads no file content while classifying protected and disguised paths", () => {
    const root = makeRoot();
    put(root, "secrets/token.txt", `${SENTINEL}\n`);
    put(root, ".env.local", `${SENTINEL}\n`);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.symlinkSync(path.join(root, "secrets", "token.txt"), path.join(root, "src", "ordinary.txt"));
    const spies = [
      vi.spyOn(fs, "readFileSync"),
      vi.spyOn(fs, "openSync"),
      vi.spyOn(fs, "readFile"),
      vi.spyOn(fsp, "readFile"),
      vi.spyOn(fsp, "open"),
    ];
    const decisions = ["secrets/token.txt", ".env.local", "src/ordinary.txt"].map((n) => decide(root, n));
    const touched = spies
      .flatMap((s) => s.mock.calls)
      .filter((args) => String(args[0]).includes(path.basename(root)));
    expect(decisions.map((d) => d.allowed)).toEqual([false, false, false]);
    expect(touched).toEqual([]);
  });

  it("allows ordinary names, including the checked non-bypass multi-dot names", () => {
    const root = makeRoot();
    put(root, "src/a.js", "export const a = 1;\n");
    const names = [
      "src/a.js", "src/keyboard.js", "docs/pemberton.md", "k.pem.bak", "api.key.test.mjs",
      "src/caf\u00e9.js", "src/not-there-yet.js",
    ];
    expect(names.map((n) => [n, decide(root, n)])).toEqual(names.map((n) => [n, { allowed: true, reason: "allowed" }]));
  });

  it("answers the same for an ordinary-named link to a protected path whether or not the target exists, and never touches it", () => {
    const present = makeRoot();
    const dangling = makeRoot();
    for (const root of [present, dangling]) {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.symlinkSync(path.join("..", "secrets", "token.txt"), path.join(root, "src", "file-link.txt"));
      fs.symlinkSync(path.join("..", "secrets"), path.join(root, "src", "dir-link"));
      fs.symlinkSync(path.join("..", ".env"), path.join(root, "src", "env-link"));
      fs.symlinkSync(path.join(root, ".ssh", "id"), path.join(root, "src", "abs-link"));
      fs.symlinkSync("missing.js", path.join(root, "src", "ok-link.js"));
    }
    put(present, "secrets/token.txt", `${SENTINEL}\n`);
    put(present, ".env", `${SENTINEL}\n`);
    put(present, ".ssh/id", `${SENTINEL}\n`);
    const names = ["src/file-link.txt", "src/dir-link/token.txt", "src/dir-link/new.txt", "src/env-link", "src/env-link/x", "src/abs-link"];
    const spies = ["lstatSync", "statSync", "existsSync", "realpathSync", "readlinkSync", "accessSync"].map((m) => vi.spyOn(fs, m));
    const answers = [present, dangling].map((root) => names.map((n) => decide(root, n)));
    const ordinary = [present, dangling].map((root) => decide(root, "src/ok-link.js"));
    const touched = spies
      .flatMap((s) => s.mock.calls)
      .map((args) => String(args[0]))
      .filter((p) => p.includes(`${path.sep}secrets`) || p.includes(`${path.sep}.env`) || p.includes(`${path.sep}.ssh`));
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]).toEqual([
      { allowed: false, reason: "protected_directory" },
      { allowed: false, reason: "protected_directory" },
      { allowed: false, reason: "protected_directory" },
      { allowed: false, reason: "protected_basename" },
      { allowed: false, reason: "protected_basename" },
      { allowed: false, reason: "protected_directory" },
    ]);
    expect(ordinary).toEqual([{ allowed: true, reason: "allowed" }, { allowed: true, reason: "allowed" }]);
    expect(touched).toEqual([]);
  });
});

describe("contentEgressDecision — name equivalence (AC8)", () => {
  it("refuses exact .pem and .key basenames in any case (a)", () => {
    const root = makeRoot();
    const names = [".pem", ".PEM", ".key", ".Key", "a/.pem"];
    expect(reasonsOf(root, names)).toEqual(names.map((n) => [n, false, "protected_extension"]));
  });

  // POSIX case: CI lanes are Linux and macOS, where a backslash is a filename character.
  it("refuses any path holding a backslash, including a real file and a symlink target (b)", () => {
    const root = makeRoot();
    put(root, "a\\.env", `${SENTINEL}\n`);
    put(root, "odd\\name.txt", "plain\n");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.symlinkSync(path.join(root, "odd\\name.txt"), path.join(root, "src", "link.txt"));
    const names = [
      "secrets\\x.txt", "a\\.env", "a\\credentials.json", "config\\database.yml", ".env\\x", "k.pem\\x",
      "src/link.txt",
    ];
    expect(reasonsOf(root, names)).toEqual(names.map((n) => [n, false, "backslash_in_path"]));
  });

  it("refuses trailing dot or space names and stream-suffix names (c, d)", () => {
    const root = makeRoot();
    const names = ["k.pem.", "k.pem ", "secrets./x.txt", ".ssh /config", "k.pem::$DATA", "secrets::$INDEX_ALLOCATION/x.txt"];
    expect(names.length).toBe(6);
    expect(admittedOf(root, names)).toEqual([]);
  });

  it("refuses 8.3 short-name aliases (e)", () => {
    const root = makeRoot();
    const names = ["secret~1/x.txt", "CREDEN~1.JSO"];
    expect(reasonsOf(root, names)).toEqual(names.map((n) => [n, false, "short_name_alias"]));
  });

  it("refuses Unicode fold, compatibility and default-ignorable variants (f)", () => {
    const root = makeRoot();
    const names = [
      ".\u017Fsh/config",
      "\uFF53\uFF45\uFF43\uFF52\uFF45\uFF54\uFF53/x.txt",
      ".e\u200Bnv",
      ".mcp\u0301.json",
      "x.\u212AEY",
    ];
    expect(names.length).toBe(5);
    expect(admittedOf(root, names)).toEqual([]);
  });

  it("refuses control characters (g)", () => {
    const root = makeRoot();
    const names = ["a.txt\u0000.pem", "k\u0000", "a\u001fb.js"];
    expect(reasonsOf(root, names)).toEqual(names.map((n) => [n, false, "control_character"]));
  });

  it("refuses multi-dot protected names and a protected directory as the last segment (h, i)", () => {
    const root = makeRoot();
    const names = ["k.tar.pem", ".env.local.bak", "secrets", "a/.ssh", ".aws"];
    expect(names.length).toBe(5);
    expect(admittedOf(root, names)).toEqual([]);
  });
});

describe("patternExistsInFile — protected excerpts", () => {
  it("returns found false, contentWithheld true and no lines in each of the three excerpt branches", () => {
    const root = makeRoot();
    put(root, PROTECTED, fileText(SENTINEL));
    const results = Object.values(BRANCH_SEARCHES).map((search) => patternExistsInFile(root, PROTECTED, search));
    expect(results.map((r) => [r.found, r.contentWithheld])).toEqual([[false, true], [false, true], [false, true]]);
    expect(results.filter((r) => JSON.stringify(r).includes(SENTINEL) || JSON.stringify(r).includes("return anchorWord"))).toEqual([]);
  });

  it("never reads a protected file and answers the same whatever it holds", () => {
    const root = makeRoot();
    put(root, PROTECTED, fileText(SENTINEL));
    put(root, ORDINARY, fileText(ORDINARY_SENTINEL));
    const spy = vi.spyOn(fs, "readFileSync");
    const searches = [...Object.values(BRANCH_SEARCHES), "  return anchorWord;", "  return    anchorWord;"];
    const results = searches.map((search) => patternExistsInFile(root, PROTECTED, search));
    const control = patternExistsInFile(root, ORDINARY, "  return anchorWord;");
    const ordinaryReads = spy.mock.calls.filter((args) => String(args[0]).endsWith(path.join("src", "app.mjs"))).length;
    expect(searches.length).toBe(5);
    expect(results.map((r) => JSON.stringify(r))).toEqual(searches.map(() => JSON.stringify(results[0])));
    expect([results[0].found, results[0].contentWithheld, "whitespaceMismatch" in results[0]]).toEqual([false, true, false]);
    expect(JSON.stringify(results)).not.toContain(SENTINEL);
    expect(control.found).toBe(true);
    expect(ordinaryReads).toBeGreaterThan(0);
    expect(openedProtected(spy)).toBe(0);
  });

  it("still returns excerpt lines for an ordinary file in each branch", () => {
    const root = makeRoot();
    put(root, ORDINARY, fileText(ORDINARY_SENTINEL));
    const results = Object.values(BRANCH_SEARCHES).map((search) => patternExistsInFile(root, ORDINARY, search));
    expect(results.map((r) => [r.found, r.contentWithheld === true, String(r.suggestion).includes(ORDINARY_SENTINEL)]))
      .toEqual([[false, false, true], [false, false, true], [false, false, true]]);
  });

  it("withholds lines when the policy cannot decide", () => {
    const root = makeRoot();
    put(root, ORDINARY, fileText(ORDINARY_SENTINEL));
    const lstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation((p, ...rest) => {
      if (String(p).endsWith(path.join("src", "app.mjs"))) {
        throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
      }
      return lstat.call(fs, p, ...rest);
    });
    const r = patternExistsInFile(root, ORDINARY, BRANCH_SEARCHES.bestWindow);
    expect([r.found, r.contentWithheld]).toEqual([false, true]);
    expect(JSON.stringify(r)).not.toContain(ORDINARY_SENTINEL);
  });
});

describe("runPlanReadyTool — pattern_exists", () => {
  it("still blocks with pattern_exists, marks contentWithheld and returns no lines, in each excerpt branch", async () => {
    const outcomes = [];
    for (const search of Object.values(BRANCH_SEARCHES)) {
      const root = planReadyProject(PROTECTED, SENTINEL, search);
      const res = await runPlanReadyTool({ projectRoot: root, problemId: STORY, projectId: "p" });
      const issue = (res.issues || []).find((i) => i.check === "pattern_exists");
      outcomes.push([
        res.ready,
        Boolean(issue),
        issue?.contentWithheld === true,
        String(issue?.suggestion).startsWith("Similar content found"),
        JSON.stringify(res).includes(SENTINEL),
        (res.issues || []).filter((i) => i.check === "search_target_withheld" && i.file === PROTECTED).length,
      ]);
    }
    expect(outcomes).toEqual([
      [false, true, true, false, false, 1],
      [false, true, true, false, false, 1],
      [false, true, true, false, false, 1],
    ]);
  });

  it("keeps the Similar content found excerpt for an ordinary target", async () => {
    const root = planReadyProject(ORDINARY, ORDINARY_SENTINEL, BRANCH_SEARCHES.bestWindow);
    const res = await runPlanReadyTool({ projectRoot: root, problemId: STORY, projectId: "p" });
    const issue = (res.issues || []).find((i) => i.check === "pattern_exists");
    expect(String(issue?.suggestion).startsWith("Similar content found:\n")).toBe(true);
    expect(String(issue?.suggestion)).toContain(ORDINARY_SENTINEL);
    expect(Boolean(issue) && "contentWithheld" in issue).toBe(false);
  });

  it("never opens a protected target and returns the same issues whether it holds the SEARCH once, twice or not at all", async () => {
    const searches = ["  return anchorWord;", "anchorWord", BRANCH_SEARCHES.noScoringLine];
    const spy = vi.spyOn(fs, "readFileSync");
    const runs = [];
    for (const search of searches) {
      const root = planReadyProject(PROTECTED, SENTINEL, search);
      const res = await runPlanReadyTool({ projectRoot: root, problemId: STORY, projectId: "p" });
      runs.push({ root, res });
    }
    const shape = ({ root, res }) => JSON.stringify((res.issues || []).map(({ pattern, ...rest }) => rest)).split(root).join("<root>");
    const named = runs.flatMap(({ res }) => (res.issues || []).filter((i) => i.file === PROTECTED));
    const withheld = runs.map(({ res }) => (res.issues || []).filter((i) => i.check === "search_target_withheld"));
    const CONTENT_CHECKS = ["pattern_unique", "pattern_exists_in_named_file", "no_search_pattern_for_modify", "planner_note_anchor_outdated", "planner_note_changed_by_hook"];
    expect(runs.map(({ res }) => res.ready)).toEqual([false, false, false]);
    expect(runs.map(shape)).toEqual(runs.map(() => shape(runs[0])));
    expect(withheld.map((list) => list.map((i) => Object.keys(i).sort()))).toEqual(
      searches.map(() => [["check", "file", "message", "reason", "suggestion"]])
    );
    expect(named.filter((i) => CONTENT_CHECKS.includes(i.check) || "matchLines" in i || "tiers" in i || "whitespaceMismatch" in i)).toEqual([]);
    expect(runs.map(({ res }) => (res.issues || []).some((i) => i.check === "pattern_exists" && i.contentWithheld === true))).toEqual([true, true, true]);
    expect(JSON.stringify(runs.map(({ res }) => res))).not.toContain(SENTINEL);
    expect(openedProtected(spy)).toBe(0);
  });

  it("still raises pattern_unique with matchLines for an ordinary target holding the SEARCH twice", async () => {
    const spy = vi.spyOn(fs, "readFileSync");
    const root = planReadyProject(ORDINARY, ORDINARY_SENTINEL, "anchorWord");
    const res = await runPlanReadyTool({ projectRoot: root, problemId: STORY, projectId: "p" });
    const unique = (res.issues || []).filter((i) => i.check === "pattern_unique" && i.file === ORDINARY);
    expect(unique.length).toBeGreaterThan(0);
    expect(Array.isArray(unique[0].matchLines)).toBe(true);
    expect(spy.mock.calls.filter((args) => String(args[0]).endsWith(path.join("src", "app.mjs"))).length).toBeGreaterThan(0);
  });

  it("blocks two authored blocks on a protected file without opening it", () => {
    const root = makeRoot();
    put(root, PROTECTED, fileText(SENTINEL));
    const spy = vi.spyOn(fs, "readFileSync");
    const body = [
      `### ${PROTECTED}`, "", "@@SEARCH", "  return anchorWord;", "@@REPLACE", "  return anchorWord + 1;", "@@END", "",
      `### ${PROTECTED}`, "", "@@SEARCH", "}", "@@REPLACE", "} // end", "@@END", "",
    ].join("\n");
    const issues = findAuthoredEditOverlapIssues({ frontmatter: { targetFiles: [{ path: PROTECTED, op: "edit" }] }, body, projectRoot: root });
    expect(issues.filter((i) => i.file === PROTECTED).map((i) => [i.check, i.contentWithheld])).toEqual([["authored_blocks_overlap", true]]);
    expect(JSON.stringify(issues)).not.toContain(SENTINEL);
    expect(openedProtected(spy)).toBe(0);
  });
});

describe("rks_refine_apply — planner-note path", () => {
  it("disk_fetch_context and add_code_snippet record content_withheld and return nothing of the file", async () => {
    const fixture = refineProject({ approved: true });
    const gate = storyChangedSinceArch(parseFrontmatter(fs.readFileSync(fixture.notePath, "utf8")), RID);
    const spy = vi.spyOn(fsp, "readFile");
    const result = await apply(fixture, [
      { type: "disk_fetch_context", data: { file: PROTECTED } },
      { type: "add_code_snippet", data: { file: PROTECTED } },
    ]);
    const entries = (result.applied || []).filter((a) => a.type === "disk_fetch_context" || a.type === "add_code_snippet");
    expect([gate.gated, gate.changed]).toEqual([true, false]);
    expect(entries.map((a) => [a.type, a.cause, a.inapplicable])).toEqual([
      ["disk_fetch_context", "content_withheld", true],
      ["add_code_snippet", "content_withheld", true],
    ]);
    expect((result.outOfBandContext || []).filter((c) => c.file === PROTECTED)).toEqual([]);
    expect(leakedTexts(fixture, result)).toEqual([]);
    expect(openedProtected(spy)).toBe(0);
  });

  it("add_search_pattern, verify_search_patterns and fix_search_pattern record content_withheld and return no anchors", async () => {
    const fixture = refineProject({ approved: true });
    const spy = vi.spyOn(fsp, "readFile");
    const result = await apply(fixture, [
      { type: "add_search_pattern", data: { file: PROTECTED } },
      { type: "verify_search_patterns", data: { file: PROTECTED, anchors: ["  return anchorWord;"] } },
      { type: "fix_search_pattern", data: { file: PROTECTED, search: "  return anchorWord;", replace: "  return anchorWord;" } },
    ]);
    const entries = (result.applied || []).filter((a) => ANCHOR_TYPES.includes(a.type));
    const planner = fs.existsSync(fixture.plannerPath) ? fs.readFileSync(fixture.plannerPath, "utf8") : "";
    expect(entries.map((a) => [a.type, a.cause, a.inapplicable, "anchors" in a])).toEqual([
      ["add_search_pattern", "content_withheld", true, false],
      ["verify_search_patterns", "content_withheld", true, false],
      ["fix_search_pattern", "content_withheld", true, false],
    ]);
    expect(planner).not.toContain("anchorWord");
    expect(leakedTexts(fixture, result)).toEqual([]);
    expect(openedProtected(spy)).toBe(0);
  });
});

describe("rks_refine_apply — note-body path", () => {
  it("disk_fetch_context and add_code_snippet under the note cap record content_withheld", async () => {
    const fixture = refineProject({ approved: false });
    const spy = vi.spyOn(fsp, "readFile");
    const result = await apply(fixture, [
      { type: "disk_fetch_context", data: { file: PROTECTED } },
      { type: "add_code_snippet", data: { file: PROTECTED } },
    ]);
    const entries = (result.applied || []).filter((a) => a.type === "disk_fetch_context" || a.type === "add_code_snippet");
    expect(entries.map((a) => [a.type, a.cause, a.inapplicable]).sort()).toEqual([
      ["add_code_snippet", "content_withheld", true],
      ["disk_fetch_context", "content_withheld", true],
    ]);
    expect((result.outOfBandContext || []).filter((c) => c.file === PROTECTED)).toEqual([]);
    expect(fs.readFileSync(fixture.notePath, "utf8")).not.toContain(`### Target: ${PROTECTED}`);
    expect(leakedTexts(fixture, result)).toEqual([]);
    expect(openedProtected(spy)).toBe(0);
  });

  it("add_code_snippet over the note cap records content_withheld and routes nothing out of band", async () => {
    const body = "## Problem\n\nProbe.\n\n" + "filler line for the note size cap\n".repeat(300);
    const fixture = refineProject({ approved: false, body });
    const spy = vi.spyOn(fsp, "readFile");
    const result = await apply(fixture, [{ type: "add_code_snippet", data: { file: PROTECTED } }]);
    const entries = (result.applied || []).filter((a) => a.type === "add_code_snippet");
    expect(body.length).toBeGreaterThan(8192);
    expect(entries.map((a) => [a.cause, a.inapplicable, a.outOfBand === true])).toEqual([["content_withheld", true, false]]);
    expect((result.outOfBandContext || []).filter((c) => c.file === PROTECTED)).toEqual([]);
    expect(leakedTexts(fixture, result)).toEqual([]);
    expect(openedProtected(spy)).toBe(0);
  });

  it("add_search_pattern disk fallback and caller anchors record content_withheld", async () => {
    const body = [
      "## Problem", "", "Probe.", "",
      `### Target: ${PROTECTED}`, "", `${FENCE3}js`, "// placeholder", FENCE3, "",
    ].join("\n");
    const fixture = refineProject({ approved: false, body });
    const spy = vi.spyOn(fsp, "readFile");
    const result = await apply(fixture, [
      { type: "add_search_pattern", data: { file: PROTECTED } },
      { type: "add_search_pattern", data: { file: PROTECTED, anchors: ["  return anchorWord;"] } },
    ]);
    const entries = (result.applied || []).filter((a) => a.type === "add_search_pattern");
    expect(entries.map((a) => [a.cause, a.inapplicable, "anchors" in a])).toEqual([
      ["content_withheld", true, false],
      ["content_withheld", true, false],
    ]);
    expect(fs.readFileSync(fixture.notePath, "utf8")).not.toContain("anchorWord");
    expect(leakedTexts(fixture, result)).toEqual([]);
    expect(openedProtected(spy)).toBe(0);
  });

  it("verify_search_patterns and fix_search_pattern return nothing of a protected file", async () => {
    const fixture = refineProject({ approved: false });
    const spy = vi.spyOn(fsp, "readFile");
    const result = await apply(fixture, [
      { type: "verify_search_patterns", data: { file: PROTECTED } },
      { type: "fix_search_pattern", data: { file: PROTECTED, search: "x = y;", replace: "x = z;" } },
    ]);
    expect(leakedTexts(fixture, result)).toEqual([]);
    expect(openedProtected(spy)).toBe(0);
  });

  it("fix_numeric_assertion on a protected file records content_withheld and neither reads nor writes it", async () => {
    const fixture = refineProject({ approved: false });
    const before = fs.readFileSync(path.join(fixture.root, PROTECTED));
    const readSpy = vi.spyOn(fsp, "readFile");
    const writeSpy = vi.spyOn(fsp, "writeFile");
    const result = await apply(fixture, [{ type: "fix_numeric_assertion", data: { file: PROTECTED, expected: 1, received: 2 } }]);
    const entries = (result.applied || []).filter((a) => a.type === "fix_numeric_assertion");
    expect(entries.map((a) => [a.cause, a.inapplicable])).toEqual([["content_withheld", true]]);
    expect(fs.readFileSync(path.join(fixture.root, PROTECTED)).equals(before)).toBe(true);
    expect(openedProtected(readSpy)).toBe(0);
    expect(openedProtected(writeSpy)).toBe(0);
    expect(leakedTexts(fixture, result)).toEqual([]);
  });

  it("ordinary paths behave as today on both paths", async () => {
    const bodyFixture = refineProject({ approved: false });
    const bodyResult = await apply(bodyFixture, [
      { type: "disk_fetch_context", data: { file: ORDINARY } },
      { type: "add_code_snippet", data: { file: ORDINARY } },
    ]);
    const plannerFixture = refineProject({ approved: true });
    const plannerResult = await apply(plannerFixture, [{ type: "add_search_pattern", data: { file: ORDINARY } }]);
    const fetched = (bodyResult.outOfBandContext || []).find((c) => c.file === ORDINARY);
    const anchors = (plannerResult.applied || []).flatMap((a) => a.anchors || []);
    expect(String(fetched?.content)).toContain(ORDINARY_SENTINEL);
    expect(fs.readFileSync(bodyFixture.notePath, "utf8")).toContain(`### Target: ${ORDINARY}`);
    expect(anchors).toEqual([`export function handle${ORDINARY_SENTINEL}(req) {`]);
  });
});

// QA round 2: every protected-file case below spies on fs and fs/promises reads and writes, gives the
// same answer whether the protected file holds the SEARCH text once, twice (in a 300+ line file), not at
// all or only after whitespace normalisation, and shows the same spies record an ordinary file's read.
const SEARCH_TEXT = "  return anchorWord;";
const AGAIN = ["export function again() {", "  const anchorWord = 2;", "  return anchorWord;", "}", ""].join("\n");
const FILLER = Array.from({ length: 320 }, (_, i) => `// filler line ${i}`).join("\n");
const VARIANT_NAMES = Object.freeze(["once", "twice", "absent", "spaced"]);
const OTHER = "src/other.mjs";
const PLANNER_SUBJECT = "qa-egress-fixture-subject";
const AID = "backlog.fix.qa-egress-analyze-fixture";
const ASSERTION = ["exp", "ect(count).toBe(1);"].join("");
const CONTENT_DERIVED_CHECKS = Object.freeze([
  "pattern_unique",
  "pattern_exists_in_named_file",
  "no_search_pattern_for_modify",
  "planner_note_anchor_outdated",
  "planner_note_changed_by_hook",
]);

/** The protected file's text holding the SEARCH text once, twice (300+ lines), not at all, or spaced. */
function protectedVariants(marker) {
  return {
    once: fileText(marker),
    twice: fileText(marker) + AGAIN + FILLER + "\n",
    absent: [`// ${marker}`, "export const nothing = 0;", ""].join("\n"),
    spaced: fileText(marker).replace(SEARCH_TEXT, "  return    anchorWord;"),
  };
}

function rootsHolding(rel, texts) {
  return texts.map((text) => {
    const root = makeRoot();
    put(root, rel, text);
    return root;
  });
}

/** Installed only after every fixture is written, so a recorded call is the code under test's. */
function contentSpies() {
  return [
    vi.spyOn(fs, "readFileSync"),
    vi.spyOn(fs, "openSync"),
    vi.spyOn(fs, "readFile"),
    vi.spyOn(fs, "writeFileSync"),
    vi.spyOn(fsp, "readFile"),
    vi.spyOn(fsp, "open"),
    vi.spyOn(fsp, "writeFile"),
  ];
}

/** Calls, across every spy, whose first argument is a path ending in the repo-relative `rel`. */
const touchesOf = (spies, rel) => {
  const suffix = path.join(...rel.split("/"));
  return spies.flatMap((s) => s.mock.calls).filter((args) => String(args[0]).endsWith(suffix)).length;
};

const norm = (root, value) => JSON.stringify(value ?? null).split(root).join("<root>");

function planReadyFixture({ files, targets, body, extraFrontmatter = [] }) {
  const root = makeRoot();
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  put(root, path.join("notes", `${STORY}.md`), [
    "---",
    `id: "${STORY}"`,
    "phase: \"arch-approved\"",
    "testExempt: true",
    ...extraFrontmatter,
    "targetFiles:",
    ...targets.flatMap((t) => [`  - path: "${t}"`, "    op: \"edit\""]),
    "---",
    "",
    body,
  ].join("\n"));
  return root;
}

/** A plan_ready story whose one target carries the given op (op:create included), with only the files given. */
function opTargetFixture({ target, op, files = {}, body }) {
  const root = makeRoot();
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  put(root, path.join("notes", `${STORY}.md`), [
    "---",
    `id: "${STORY}"`,
    "phase: \"arch-approved\"",
    "testExempt: true",
    "targetFiles:",
    `  - path: "${target}"`,
    `    op: "${op}"`,
    "---",
    "",
    body,
  ].join("\n"));
  return root;
}
const createBlock = (target) => [`### ${target}`, "", `${FENCE3}js`, "export const fresh = 1;", FENCE3, ""].join("\n");
const withheldOf = (res) => (res.issues || []).filter((i) => i.check === "search_target_withheld");
const checksNaming = (res, file) => (res.issues || []).filter((i) => i.file === file).map((i) => i.check);

const editBlock = (target, search) =>
  [`### ${target}`, "", "@@SEARCH", search, "@@REPLACE", `${search} // changed`, "@@END", ""].join("\n");
const planReady = (root) => runPlanReadyTool({ projectRoot: root, problemId: STORY, projectId: "p" });
const verdictOf = (res) => ({ ready: res.ready, issues: res.issues || [], warnings: res.warnings || [] });

/** git show calls that read the planner note's history or the protected file. */
const plannerShows = () => gitCalls.filter(([cmd, args]) =>
  cmd === "git" && Array.isArray(args) && args[0] === "show" &&
  args.some((a) => String(a).includes(".planner-note.md") || String(a).includes(PROTECTED))).length;

function plannerNoteProject(target, text, anchor) {
  const root = planReadyFixture({
    files: { [target]: text },
    targets: [target],
    body: "## Problem\n\nProbe.\n",
    extraFrontmatter: [`${SUBJECT_KEY}: "${PLANNER_SUBJECT}"`],
  });
  const built = buildPlannerNoteText({
    storyId: STORY,
    archSubject: PLANNER_SUBJECT,
    current: null,
    items: [{ kind: "anchor", path: target, content: anchor }],
    sectionLabel: "session=none",
    now: new Date(0),
  });
  put(root, path.join("notes", `${STORY}.planner-note.md`), built.text);
  return root;
}

const overlapBody = (target) => [
  `### ${target}`, "", "@@SEARCH", SEARCH_TEXT, "@@REPLACE", "  return anchorWord + 1;", "@@END", "",
  `### ${target}`, "", "@@SEARCH", "}", "@@REPLACE", "} // end", "@@END", "",
].join("\n");
const overlapOf = (target, root) =>
  findAuthoredEditOverlapIssues({ frontmatter: { targetFiles: [{ path: target, op: "edit" }] }, body: overlapBody(target), projectRoot: root });

function analyzeProject(target, text) {
  const root = makeRoot();
  put(root, target, text);
  const body = ["## Problem", "", "Probe.", "", `### ${target} (search/replace)`, "", `${FENCE3}js`, SEARCH_TEXT, FENCE3, ""].join("\n");
  put(root, path.join("notes", `${AID}.md`), noteText({
    id: AID,
    title: "Analyze fixture",
    status: "not-implemented",
    phase: "ready",
    targetFiles: [{ path: target, op: "edit" }],
    testRequirements: ["one"],
  }, body));
  return root;
}
const analyze = (root) =>
  runRefineTool({ projectRoot: root, problemId: AID, trigger: "plan_failed", context: "plan failed", projectId: "p" });

/** One refine fixture per protected-file text, plus a control apply that reads an ordinary file. */
async function applyAcrossVariants(options, refinements, texts = protectedVariants(SENTINEL)) {
  const fixtures = Object.values(texts).map((protectedText) => refineProject({ ...options, protectedText }));
  const controlFixture = refineProject(options);
  const gates = fixtures.map((f) => storyChangedSinceArch(parseFrontmatter(fs.readFileSync(f.notePath, "utf8")), RID));
  const before = fixtures.map((f) => {
    const abs = path.join(f.root, PROTECTED);
    return [fs.readFileSync(abs, "utf8"), fs.statSync(abs).mtimeMs];
  });
  const spies = contentSpies();
  const results = [];
  for (const fixture of fixtures) results.push(await apply(fixture, refinements));
  const protectedTouches = touchesOf(spies, PROTECTED);
  await apply(controlFixture, [{ type: "disk_fetch_context", data: { file: ORDINARY } }]);
  return { fixtures, results, spies, gates, before, protectedTouches, ordinaryTouches: touchesOf(spies, ORDINARY) };
}

const entriesOf = (result, types) => (result?.applied || []).filter((a) => types.includes(a.type));
const shapesOf = (run, pick) => run.fixtures.map((f, i) => norm(f.root, pick(run.results[i])));
const leaksOf = (run) => run.fixtures.flatMap((f, i) => leakedTexts(f, run.results[i]));
const notesOf = (run) => run.fixtures.map((f) => fs.readFileSync(f.notePath, "utf8"));
const plannersOf = (run) => run.fixtures.map((f) => (fs.existsSync(f.plannerPath) ? fs.readFileSync(f.plannerPath, "utf8") : ""));

describe("protected targets — never opened, same answer whatever the file holds", () => {
  it("patternExistsInFile withholds every excerpt branch without opening the file, whatever it holds", () => {
    const variants = protectedVariants(SENTINEL);
    const roots = rootsHolding(PROTECTED, VARIANT_NAMES.map((name) => variants[name]));
    const spies = contentSpies();
    const results = roots.flatMap((root) => Object.values(BRANCH_SEARCHES).map((search) => patternExistsInFile(root, PROTECTED, search)));
    expect(results.length).toBe(VARIANT_NAMES.length * 3);
    expect(results.map((r) => JSON.stringify(r))).toEqual(results.map(() => JSON.stringify(results[0])));
    expect([results[0].found, results[0].contentWithheld]).toEqual([false, true]);
    expect(JSON.stringify(results)).not.toContain(SENTINEL);
    expect(JSON.stringify(results)).not.toContain("return anchorWord");
    expect(touchesOf(spies, PROTECTED)).toBe(0);
  });

  it("patternExistsInFile never opens a protected file and answers byte-identically for every SEARCH and every file content", () => {
    const variants = protectedVariants(SENTINEL);
    const roots = rootsHolding(PROTECTED, VARIANT_NAMES.map((name) => variants[name]));
    const [ordinaryRoot] = rootsHolding(ORDINARY, [fileText(ORDINARY_SENTINEL)]);
    const searches = [...Object.values(BRANCH_SEARCHES), SEARCH_TEXT, "  return    anchorWord;"];
    const spies = contentSpies();
    const results = roots.flatMap((root) => searches.map((search) => patternExistsInFile(root, PROTECTED, search)));
    const protectedTouches = touchesOf(spies, PROTECTED);
    const control = patternExistsInFile(ordinaryRoot, ORDINARY, SEARCH_TEXT);
    expect(results.length).toBe(VARIANT_NAMES.length * searches.length);
    expect(results.map((r) => JSON.stringify(r))).toEqual(results.map(() => JSON.stringify(results[0])));
    expect([results[0].found, results[0].contentWithheld, "whitespaceMismatch" in results[0]]).toEqual([false, true, false]);
    expect(JSON.stringify(results)).not.toContain(SENTINEL);
    expect(control.found).toBe(true);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
    expect(protectedTouches).toBe(0);
  });

  it("runPlanReadyTool blocks a protected-only story in every excerpt branch without opening the file, whatever it holds", async () => {
    const variants = protectedVariants(SENTINEL);
    const fixtures = Object.values(BRANCH_SEARCHES).flatMap((search) => VARIANT_NAMES.map((name) => ({
      search,
      root: planReadyFixture({ files: { [PROTECTED]: variants[name] }, targets: [PROTECTED], body: editBlock(PROTECTED, search) }),
    })));
    const spies = contentSpies();
    const runs = [];
    for (const fixture of fixtures) runs.push({ ...fixture, res: await planReady(fixture.root) });
    const outcomes = runs.map(({ res }) => {
      const issue = (res.issues || []).find((i) => i.check === "pattern_exists");
      return [
        res.ready,
        issue?.contentWithheld === true,
        String(issue?.suggestion).startsWith("Similar content found"),
        (res.issues || []).filter((i) => i.check === "search_target_withheld" && i.file === PROTECTED).length,
      ];
    });
    const branchDrift = Object.values(BRANCH_SEARCHES).map((search) => {
      const shapes = runs.filter((r) => r.search === search).map((r) => norm(r.root, verdictOf(r.res)));
      return shapes.filter((s) => s !== shapes[0]).length;
    });
    expect(runs.length).toBe(3 * VARIANT_NAMES.length);
    expect(outcomes).toEqual(runs.map(() => [false, true, false, 1]));
    expect(branchDrift).toEqual([0, 0, 0]);
    expect(JSON.stringify(runs.map((r) => r.res))).not.toContain(SENTINEL);
    expect(touchesOf(spies, PROTECTED)).toBe(0);
  });

  it("runPlanReadyTool never opens a protected target and returns the same issues whether it holds the SEARCH once, twice, not at all or spaced", async () => {
    const variants = protectedVariants(SENTINEL);
    const roots = VARIANT_NAMES.map((name) => planReadyFixture({
      files: { [PROTECTED]: variants[name], [OTHER]: "export const other = 1;\n" },
      targets: [PROTECTED, OTHER],
      body: editBlock(PROTECTED, SEARCH_TEXT),
    }));
    const spies = contentSpies();
    const runs = [];
    for (const root of roots) runs.push({ root, res: await planReady(root) });
    const shapes = runs.map(({ root, res }) => norm(root, verdictOf(res)));
    const named = runs.flatMap(({ res }) => (res.issues || []).filter((i) => i.file === PROTECTED));
    const withheld = runs.map(({ res }) => (res.issues || []).filter((i) => i.check === "search_target_withheld"));
    expect(runs.map(({ res }) => res.ready)).toEqual(VARIANT_NAMES.map(() => false));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(withheld.map((list) => list.map((i) => [i.file, Object.keys(i).sort()]))).toEqual(
      VARIANT_NAMES.map(() => [[PROTECTED, ["check", "file", "message", "reason", "suggestion"]]])
    );
    expect(named.filter((i) => CONTENT_DERIVED_CHECKS.includes(i.check) || "matchLines" in i || "tiers" in i || "whitespaceMismatch" in i)).toEqual([]);
    expect(runs.map(({ res }) => (res.issues || []).some((i) => i.check === "pattern_exists" && i.contentWithheld === true)))
      .toEqual(VARIANT_NAMES.map(() => true));
    expect(JSON.stringify(runs.map(({ res }) => res))).not.toContain(SENTINEL);
    expect(touchesOf(spies, OTHER)).toBeGreaterThan(0);
    expect(touchesOf(spies, PROTECTED)).toBe(0);
  });

  it("runPlanReadyTool checks a planner-note anchor for a protected file against neither the file nor its git history", async () => {
    const variants = protectedVariants(SENTINEL);
    const roots = VARIANT_NAMES.map((name) => plannerNoteProject(PROTECTED, variants[name], SEARCH_TEXT));
    const ordinaryRoot = plannerNoteProject(ORDINARY, fileText(ORDINARY_SENTINEL), "  return missingAnchor;");
    gitCalls.length = 0;
    const spies = contentSpies();
    const runs = [];
    for (const root of roots) runs.push({ root, res: await planReady(root) });
    const protectedShows = plannerShows();
    const protectedTouches = touchesOf(spies, PROTECTED);
    gitCalls.length = 0;
    const ordinary = await planReady(ordinaryRoot);
    const ordinaryShows = plannerShows();
    const shapes = runs.map(({ root, res }) => norm(root, verdictOf(res)));
    const named = runs.flatMap(({ res }) => (res.issues || []).filter((i) => i.file === PROTECTED));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(runs.map(({ res }) => (res.issues || []).filter((i) => i.check === "search_target_withheld" && i.file === PROTECTED).length))
      .toEqual(VARIANT_NAMES.map(() => 1));
    expect(named.filter((i) => i.check === "planner_note_anchor_outdated" || i.check === "planner_note_changed_by_hook")).toEqual([]);
    expect(JSON.stringify(runs.map(({ res }) => res))).not.toContain(SENTINEL);
    expect(protectedTouches).toBe(0);
    expect(protectedShows).toBe(0);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
    expect(ordinaryShows).toBeGreaterThan(0);
    expect((ordinary.issues || []).some((i) => i.check === "planner_note_changed_by_hook" && i.file === ORDINARY)).toBe(true);
  });

  it("runPlanReadyTool raises exactly one search_target_withheld for a protected op:create target with an authorable block", async () => {
    const CREATED = "secrets/new.mjs";
    const ORDINARY_CREATED = "src/new.mjs";
    const protectedRoot = opTargetFixture({ target: CREATED, op: "create", body: createBlock(CREATED) });
    const ordinaryRoot = opTargetFixture({ target: ORDINARY_CREATED, op: "create", body: createBlock(ORDINARY_CREATED) });
    const spies = contentSpies();
    const res = await planReady(protectedRoot);
    const control = await planReady(ordinaryRoot);
    expect(fs.existsSync(path.join(protectedRoot, CREATED))).toBe(false);
    expect(res.ready).toBe(false);
    expect(withheldOf(res).map((i) => [i.file, i.reason])).toEqual([[CREATED, "protected_directory"]]);
    expect(checksNaming(res, CREATED).filter((c) => c === "create_target_no_authorable_block")).toEqual([]);
    expect(checksNaming(control, ORDINARY_CREATED).filter((c) => c === "create_target_no_authorable_block" || c === "search_target_withheld")).toEqual([]);
    expect(touchesOf(spies, CREATED)).toBe(0);
  });

  it("runPlanReadyTool raises exactly one search_target_withheld for a protected op:edit target missing from disk", async () => {
    const MISSING = "secrets/gone.mjs";
    const missingRoot = opTargetFixture({ target: MISSING, op: "edit", body: editBlock(MISSING, SEARCH_TEXT) });
    const presentRoot = opTargetFixture({ target: MISSING, op: "edit", files: { [MISSING]: fileText(SENTINEL) }, body: editBlock(MISSING, SEARCH_TEXT) });
    const spies = contentSpies();
    const missing = await planReady(missingRoot);
    const present = await planReady(presentRoot);
    expect(fs.existsSync(path.join(missingRoot, MISSING))).toBe(false);
    expect([missing.ready, present.ready]).toEqual([false, false]);
    expect(withheldOf(missing).map((i) => [i.file, i.reason])).toEqual([[MISSING, "protected_directory"]]);
    expect(JSON.stringify(withheldOf(missing))).toBe(JSON.stringify(withheldOf(present)));
    expect(JSON.stringify([missing, present])).not.toContain(SENTINEL);
    expect(touchesOf(spies, MISSING)).toBe(0);
  });

  it("findAuthoredEditOverlapIssues blocks two authored blocks on a protected file without opening it, whatever it holds", () => {
    const variants = protectedVariants(SENTINEL);
    const roots = rootsHolding(PROTECTED, VARIANT_NAMES.map((name) => variants[name]));
    const [ordinaryRoot] = rootsHolding(ORDINARY, [fileText(ORDINARY_SENTINEL)]);
    const spies = contentSpies();
    const results = roots.map((root) => overlapOf(PROTECTED, root));
    const protectedTouches = touchesOf(spies, PROTECTED);
    overlapOf(ORDINARY, ordinaryRoot);
    const shapes = results.map((issues, i) => norm(roots[i], issues));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(results[0].filter((i) => i.file === PROTECTED).map((i) => [i.check, i.contentWithheld])).toEqual([["authored_blocks_overlap", true]]);
    expect(JSON.stringify(results)).not.toContain(SENTINEL);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
    expect(protectedTouches).toBe(0);
  });

  it("rks_refine (analyze) never opens a protected snippet target and reports content_withheld the same whatever it holds", async () => {
    const variants = protectedVariants(SENTINEL);
    const roots = VARIANT_NAMES.map((name) => analyzeProject(PROTECTED, variants[name]));
    const ordinaryRoot = analyzeProject(ORDINARY, protectedVariants(ORDINARY_SENTINEL).twice);
    const spies = contentSpies();
    const runs = [];
    for (const root of roots) runs.push({ root, res: await analyze(root) });
    const protectedTouches = touchesOf(spies, PROTECTED);
    const ordinary = await analyze(ordinaryRoot);
    const pick = (res) => ({ snippetIssues: res.analysis?.snippetIssues, decomposeReasons: res.analysis?.decomposeReasons, suggestions: res.suggestions });
    const shapes = runs.map(({ root, res }) => norm(root, pick(res)));
    const ordinaryIssues = ordinary.analysis?.snippetIssues || [];
    expect(runs.map(({ res }) => res.ok)).toEqual(VARIANT_NAMES.map(() => true));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(runs[0].res.analysis.snippetIssues).toEqual([{ file: PROTECTED, issue: "content_withheld", reason: "protected_directory" }]);
    expect(runs.map(({ res }) => res.analysis.decomposeReasons)).toEqual(VARIANT_NAMES.map(() => []));
    expect((runs[0].res.suggestions || []).filter((s) => s.type === "fix_search_pattern")).toEqual([]);
    expect(JSON.stringify(runs.map(({ res }) => res))).not.toContain(SENTINEL);
    expect(ordinaryIssues.map((i) => [i.file, i.issue, Array.isArray(i.matchLines)])).toEqual([[ORDINARY, "ambiguous", true]]);
    expect((ordinary.analysis?.decomposeReasons || []).some((r) => r.startsWith(`large file edit: ${ORDINARY}`))).toBe(true);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
    expect(protectedTouches).toBe(0);
  });

  it("rks_refine_apply planner-note disk_fetch_context and add_code_snippet never open a protected file, whatever it holds", async () => {
    const types = ["disk_fetch_context", "add_code_snippet"];
    const run = await applyAcrossVariants({ approved: true }, [
      { type: "disk_fetch_context", data: { file: PROTECTED } },
      { type: "add_code_snippet", data: { file: PROTECTED } },
    ]);
    const shapes = shapesOf(run, (r) => entriesOf(r, types));
    expect(run.gates.map((g) => [g.gated, g.changed])).toEqual(run.fixtures.map(() => [true, false]));
    expect(run.results.map((r) => entriesOf(r, types).map((a) => [a.type, a.cause, a.inapplicable]))).toEqual(run.fixtures.map(() => [
      ["disk_fetch_context", "content_withheld", true],
      ["add_code_snippet", "content_withheld", true],
    ]));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(run.results.flatMap((r) => (r.outOfBandContext || []).filter((c) => c.file === PROTECTED))).toEqual([]);
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });

  it("rks_refine_apply planner-note anchor refinements never open a protected file and write no anchor for it, whatever it holds", async () => {
    const run = await applyAcrossVariants({ approved: true }, [
      { type: "add_search_pattern", data: { file: PROTECTED } },
      { type: "verify_search_patterns", data: { file: PROTECTED, anchors: [SEARCH_TEXT] } },
      { type: "fix_search_pattern", data: { file: PROTECTED, search: SEARCH_TEXT, replace: SEARCH_TEXT } },
    ]);
    const shapes = shapesOf(run, (r) => entriesOf(r, ANCHOR_TYPES));
    expect(run.results.map((r) => entriesOf(r, ANCHOR_TYPES).map((a) => [a.type, a.cause, a.inapplicable, "anchors" in a]))).toEqual(run.fixtures.map(() => [
      ["add_search_pattern", "content_withheld", true, false],
      ["verify_search_patterns", "content_withheld", true, false],
      ["fix_search_pattern", "content_withheld", true, false],
    ]));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(plannersOf(run).filter((text) => text.includes(encodeURIComponent(PROTECTED)) || text.includes(`anchor: ${PROTECTED}`))).toEqual([]);
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });

  it("rks_refine_apply note-body disk_fetch_context and add_code_snippet under the cap never open a protected file, whatever it holds", async () => {
    const types = ["disk_fetch_context", "add_code_snippet"];
    const run = await applyAcrossVariants({ approved: false }, [
      { type: "disk_fetch_context", data: { file: PROTECTED } },
      { type: "add_code_snippet", data: { file: PROTECTED } },
    ]);
    const shapes = shapesOf(run, (r) => entriesOf(r, types));
    expect(run.results.map((r) => entriesOf(r, types).map((a) => [a.type, a.cause, a.inapplicable]).sort())).toEqual(run.fixtures.map(() => [
      ["add_code_snippet", "content_withheld", true],
      ["disk_fetch_context", "content_withheld", true],
    ]));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(run.results.flatMap((r) => (r.outOfBandContext || []).filter((c) => c.file === PROTECTED))).toEqual([]);
    expect(notesOf(run).filter((text) => text.includes(`### Target: ${PROTECTED}`))).toEqual([]);
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });

  it("rks_refine_apply note-body add_code_snippet over the cap never opens a protected file and routes nothing out of band, whatever it holds", async () => {
    const body = "## Problem\n\nProbe.\n\n" + "filler line for the note size cap\n".repeat(300);
    const run = await applyAcrossVariants({ approved: false, body }, [{ type: "add_code_snippet", data: { file: PROTECTED } }]);
    const shapes = shapesOf(run, (r) => entriesOf(r, ["add_code_snippet"]));
    expect(body.length).toBeGreaterThan(8192);
    expect(run.results.map((r) => entriesOf(r, ["add_code_snippet"]).map((a) => [a.cause, a.inapplicable, a.outOfBand === true])))
      .toEqual(run.fixtures.map(() => [["content_withheld", true, false]]));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(run.results.flatMap((r) => (r.outOfBandContext || []).filter((c) => c.file === PROTECTED))).toEqual([]);
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });

  it("rks_refine_apply note-body add_search_pattern never opens a protected file on the disk-fallback or caller-anchor route, whatever it holds", async () => {
    const body = ["## Problem", "", "Probe.", "", `### Target: ${PROTECTED}`, "", `${FENCE3}js`, "// placeholder", FENCE3, ""].join("\n");
    const run = await applyAcrossVariants({ approved: false, body }, [
      { type: "add_search_pattern", data: { file: PROTECTED } },
      { type: "add_search_pattern", data: { file: PROTECTED, anchors: [SEARCH_TEXT] } },
    ]);
    const shapes = shapesOf(run, (r) => entriesOf(r, ["add_search_pattern"]));
    expect(run.results.map((r) => entriesOf(r, ["add_search_pattern"]).map((a) => [a.cause, a.inapplicable, "anchors" in a]))).toEqual(run.fixtures.map(() => [
      ["content_withheld", true, false],
      ["content_withheld", true, false],
    ]));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(notesOf(run).filter((text) => text.includes("anchorWord"))).toEqual([]);
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });

  it("rks_refine_apply note-body verify_search_patterns and fix_search_pattern never open a protected file, whatever it holds", async () => {
    const types = ["verify_search_patterns", "fix_search_pattern"];
    const run = await applyAcrossVariants({ approved: false }, [
      { type: "verify_search_patterns", data: { file: PROTECTED } },
      { type: "fix_search_pattern", data: { file: PROTECTED, search: "x = y;", replace: "x = z;" } },
    ]);
    const shapes = shapesOf(run, (r) => entriesOf(r, types));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });

  it("rks_refine_apply fix_numeric_assertion never reads or writes a protected file, whatever it holds", async () => {
    const base = fileText(SENTINEL);
    const texts = { once: `${base}${ASSERTION}\n`, twice: `${base}${ASSERTION}\n${ASSERTION}\n`, absent: base };
    const run = await applyAcrossVariants({ approved: false }, [
      { type: "fix_numeric_assertion", data: { file: PROTECTED, expected: 1, received: 2 } },
    ], texts);
    const after = run.fixtures.map((f) => {
      const abs = path.join(f.root, PROTECTED);
      return [fs.readFileSync(abs, "utf8"), fs.statSync(abs).mtimeMs];
    });
    const shapes = shapesOf(run, (r) => entriesOf(r, ["fix_numeric_assertion"]));
    expect(run.results.map((r) => entriesOf(r, ["fix_numeric_assertion"]).map((a) => [a.cause, a.inapplicable])))
      .toEqual(run.fixtures.map(() => [["content_withheld", true]]));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(after).toEqual(run.before);
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });

  it("rks_refine_apply note-body add_search_pattern refuses a protected target before extracting an anchor from its Target section", async () => {
    const body = [
      "## Problem", "", "Probe.", "", `### Target: ${PROTECTED}`, "", `${FENCE3}js`,
      "export function fromFence() {", "  return 1;", "}", FENCE3, "",
    ].join("\n");
    const run = await applyAcrossVariants({ approved: false, body }, [{ type: "add_search_pattern", data: { file: PROTECTED } }]);
    const shapes = shapesOf(run, (r) => entriesOf(r, ["add_search_pattern"]));
    expect(run.results.map((r) => entriesOf(r, ["add_search_pattern"]).map((a) => [a.cause, a.inapplicable, "anchors" in a])))
      .toEqual(run.fixtures.map(() => [["content_withheld", true, false]]));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(notesOf(run).map((text) => text.split("export function fromFence").length - 1)).toEqual(run.fixtures.map(() => 1));
    expect(leaksOf(run)).toEqual([]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
    expect(run.protectedTouches).toBe(0);
  });
});

// QA round 4: AC5 (b), the AC11 line counts, AC12 and AC13. Every protected-file case spies on node:fs and
// node:fs/promises, gives the same answer whatever the file holds, and shows the same spies record an
// ordinary file's read.
const EXEMPLAR_PROTECTED = "tests/unit/credentials.test.mjs";
const EXEMPLAR_ORDINARY = "tests/unit/widget.test.mjs";
const exemplarText = (marker, lines) => [
  `// ${marker}`,
  'import { describe, it, expect } from "vitest";',
  ...Array.from({ length: lines }, (_, i) => `// exemplar filler ${i}`),
  "",
].join("\n");

/** add_test_exemplar where the protected test file is the only token-matching candidate, plus a control with an ordinary one. */
async function exemplarRuns(approved) {
  const variants = [exemplarText(SENTINEL, 2), exemplarText(SENTINEL, 40)];
  const fixtures = variants.map((text) => {
    const fixture = refineProject({ approved });
    put(fixture.root, EXEMPLAR_PROTECTED, text);
    return fixture;
  });
  const control = refineProject({ approved });
  put(control.root, EXEMPLAR_PROTECTED, variants[1]);
  put(control.root, EXEMPLAR_ORDINARY, exemplarText(ORDINARY_SENTINEL, 40));
  const spies = [...contentSpies(), vi.spyOn(fsp, "stat")];
  const results = [];
  for (const fixture of fixtures) {
    results.push(await apply(fixture, [{ type: "add_test_exemplar", data: { editTargetDirs: ["lib/credentials"] } }]));
  }
  const protectedTouches = touchesOf(spies, EXEMPLAR_PROTECTED);
  const controlResult = await apply(control, [{ type: "add_test_exemplar", data: { editTargetDirs: ["lib/credentials", "lib/widget"] } }]);
  return {
    fixtures,
    results,
    controlResult,
    protectedTouches,
    allProtectedTouches: touchesOf(spies, EXEMPLAR_PROTECTED),
    ordinaryTouches: touchesOf(spies, EXEMPLAR_ORDINARY),
  };
}

const LINE_EDIT = "secrets/big.mjs";
const LINE_CREATE = "secrets/made.mjs";
const linesOf = (marker, count) => Array.from({ length: count }, (_, i) => (i === 0 ? `// ${marker}` : `// line ${i}`)).join("\n");

function lineCountProject(targets, files) {
  const root = makeRoot();
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  put(root, path.join("notes", `${AID}.md`), noteText({
    id: AID,
    title: "Analyze fixture",
    status: "not-implemented",
    phase: "ready",
    targetFiles: targets,
    testRequirements: ["one"],
  }, "## Problem\n\nProbe.\n"));
  return root;
}

const srPlan = (stepPath, search) => ({
  steps: [{ id: "s1", action: "search_replace", path: stepPath, edits: [{ search, replace: `${search} // changed` }] }],
});
const editFilePlan = (stepPath) => ({ steps: [{ id: "s1", action: "edit_file", path: stepPath }] });
const WS_SEARCH = ".nav-item {\n  display: flex;\n}";
const wsText = (marker) => [`// ${marker}`, "  .nav-item {", "    display: flex;", "  }", ""].join("\n");
const PLAN_VARIANTS = Object.freeze(["once", "twice", "absent"]);

const MCP_PATH = ".mcp.json";
const GUARD_QUOTE = '  "mcpServers": {';
const GUARD_FIXTURE_ID = "backlog.fix.qa-egress-guard-fixture";
const GUARD_REVIEW_KEY = ["arch", "guard", "review"].join("_");
const GUARD_ENTRY = Object.freeze({ file: MCP_PATH, today: GUARD_QUOTE, after: "unchanged", result: "kept" });
const mcpTexts = Object.freeze({
  holds: ["{", GUARD_QUOTE, `    "probe": "${SENTINEL}"`, "  }", "}", ""].join("\n"),
  absent: ["{", `  "probe": "${SENTINEL}"`, "}", ""].join("\n"),
});
const thrownBy = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return String(err?.message || err);
  }
};

/** A routekit-kind fixture (it holds packages/mcp-rks/package.json) whose story's guard review quotes .mcp.json. */
function guardProject(mcpText) {
  const root = makeRoot();
  put(root, path.join("packages", "mcp-rks", "package.json"), "{}\n");
  put(root, MCP_PATH, mcpText);
  put(root, path.join("notes", `${GUARD_FIXTURE_ID}.md`), noteText({
    id: GUARD_FIXTURE_ID,
    title: "Guard fixture",
    status: "not-implemented",
    phase: "arch-approved",
    targetFiles: [{ path: MCP_PATH, op: "edit" }],
    testRequirements: ["one"],
    [GUARD_REVIEW_KEY]: [JSON.stringify(GUARD_ENTRY)],
  }, "## Problem\n\nProbe.\n"));
  return root;
}

describe("rks_refine_apply — add_test_exemplar never takes a protected test file (AC5 b)", () => {
  it("planner-note add_test_exemplar never stats or reads a protected test file, uses the framework fallback, and still chooses an ordinary candidate", async () => {
    const run = await exemplarRuns(true);
    const shapes = shapesOf(run, (r) => entriesOf(r, ["add_test_exemplar"]));
    expect(run.results.map((r) => entriesOf(r, ["add_test_exemplar"]).map((a) => /framework fallback.*vitest/.test(String(a.result))))).toEqual([[true], [true]]);
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(plannersOf(run).filter((text) => text.includes(EXEMPLAR_PROTECTED))).toEqual([]);
    expect(leaksOf(run)).toEqual([]);
    expect(run.protectedTouches).toBe(0);
    expect(run.allProtectedTouches).toBe(0);
    expect(entriesOf(run.controlResult, ["add_test_exemplar"]).map((a) => String(a.result).includes(EXEMPLAR_ORDINARY))).toEqual([true]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
  });

  it("note-body add_test_exemplar never stats or reads a protected test file, uses the framework fallback, and still chooses an ordinary candidate", async () => {
    const run = await exemplarRuns(false);
    const shapes = shapesOf(run, (r) => entriesOf(r, ["add_test_exemplar"]));
    expect(run.results.map((r) => entriesOf(r, ["add_test_exemplar"]).map((a) => /framework fallback.*vitest/.test(String(a.result))))).toEqual([[true], [true]]);
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(notesOf(run).filter((text) => text.includes(EXEMPLAR_PROTECTED))).toEqual([]);
    expect(leaksOf(run)).toEqual([]);
    expect(run.protectedTouches).toBe(0);
    expect(run.allProtectedTouches).toBe(0);
    expect(entriesOf(run.controlResult, ["add_test_exemplar"]).map((a) => String(a.result).includes(EXEMPLAR_ORDINARY))).toEqual([true]);
    expect(run.ordinaryTouches).toBeGreaterThan(0);
  });
});

describe("rks_refine (analyze) — line counts (AC11)", () => {
  it("rks_refine (analyze) reads a protected op:edit or op:create target neither for existence nor for its line count, whatever its length", async () => {
    const protectedTargets = [{ path: LINE_EDIT, op: "edit" }, { path: LINE_CREATE, op: "create" }];
    const roots = [1, 400].map((count) => lineCountProject(protectedTargets, {
      [LINE_EDIT]: linesOf(SENTINEL, count),
      [LINE_CREATE]: linesOf(SENTINEL, count),
    }));
    const ordinaryRoot = lineCountProject(
      [{ path: "src/big.mjs", op: "edit" }, { path: "src/made.mjs", op: "create" }],
      { "src/big.mjs": linesOf(ORDINARY_SENTINEL, 400), "src/made.mjs": linesOf(ORDINARY_SENTINEL, 400) },
    );
    const spies = [...contentSpies(), vi.spyOn(fs, "existsSync")];
    const runs = [];
    for (const root of roots) runs.push({ root, res: await analyze(root) });
    const protectedTouches = touchesOf(spies, LINE_EDIT) + touchesOf(spies, LINE_CREATE);
    const ordinary = await analyze(ordinaryRoot);
    const pick = (res) => ({ decomposeReasons: res.analysis?.decomposeReasons, suggestions: res.suggestions });
    const shapes = runs.map(({ root, res }) => norm(root, pick(res)));
    const ordinaryReasons = ordinary.analysis?.decomposeReasons || [];
    expect(runs.map(({ res }) => res.ok)).toEqual([true, true]);
    expect(shapes[1]).toBe(shapes[0]);
    expect(runs.map(({ res }) => res.analysis.decomposeReasons)).toEqual([[], []]);
    expect(JSON.stringify(runs.map(({ res }) => res))).not.toContain(SENTINEL);
    expect(protectedTouches).toBe(0);
    expect(ordinaryReasons.some((r) => r.startsWith("large file edit: src/big.mjs"))).toBe(true);
    expect(ordinaryReasons.some((r) => r.includes("op:create target already exists") && r.endsWith("src/made.mjs"))).toBe(true);
    expect(touchesOf(spies, "src/big.mjs")).toBeGreaterThan(0);
  });
});

describe("plan-path validators — protected targets (AC12)", () => {
  it("validateSearchReplacePatterns (validation) records one contentWithheld error for a protected target without opening it, whatever it holds", () => {
    const variants = protectedVariants(SENTINEL);
    const roots = rootsHolding(PROTECTED, PLAN_VARIANTS.map((name) => variants[name]));
    const [ordinaryRoot] = rootsHolding(ORDINARY, [protectedVariants(ORDINARY_SENTINEL).twice]);
    const plans = roots.map(() => srPlan(PROTECTED, SEARCH_TEXT));
    const control = srPlan(ORDINARY, SEARCH_TEXT);
    const spies = contentSpies();
    roots.forEach((root, i) => validatePlanSearchReplace(plans[i], root));
    const protectedTouches = touchesOf(spies, PROTECTED);
    validatePlanSearchReplace(control, ordinaryRoot);
    const shapes = plans.map((plan, i) => norm(roots[i], plan.validationErrors));
    const errors = plans[0].validationErrors || [];
    expect(plans.map((plan) => plan.status)).toEqual(PLAN_VARIANTS.map(() => "needs_refinement"));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(errors.map((e) => [e.contentWithheld, String(e.error).includes(PROTECTED), String(e.error).includes("protected_directory")])).toEqual([[true, true, true]]);
    expect(errors.filter((e) => /whitespace mismatch|not found|ambiguous|occurrences/.test(String(e.error)) || "possiblyStale" in e || "refinementType" in e)).toEqual([]);
    expect(JSON.stringify(plans)).not.toContain(SENTINEL);
    expect(protectedTouches).toBe(0);
    expect((control.validationErrors || []).map((e) => e.refinementType)).toEqual(["ambiguous_pattern"]);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
  });

  it("autoCorrectSearchPatterns leaves a protected step's SEARCH byte-identical without opening the file, and still corrects an ordinary one", () => {
    const [protectedRoot] = rootsHolding(PROTECTED, [wsText(SENTINEL)]);
    const [ordinaryRoot] = rootsHolding(ORDINARY, [wsText(ORDINARY_SENTINEL)]);
    const protectedPlan = srPlan(PROTECTED, WS_SEARCH);
    const ordinaryPlan = srPlan(ORDINARY, WS_SEARCH);
    const spies = contentSpies();
    autoCorrectSearchPatterns(protectedPlan, protectedRoot);
    const protectedTouches = touchesOf(spies, PROTECTED);
    autoCorrectSearchPatterns(ordinaryPlan, ordinaryRoot);
    expect(protectedPlan.steps[0].edits[0].search).toBe(WS_SEARCH);
    expect(protectedPlan._whitespaceCorrections || []).toEqual([]);
    expect(JSON.stringify(protectedPlan)).not.toContain(SENTINEL);
    expect(protectedTouches).toBe(0);
    expect(ordinaryPlan.steps[0].edits[0].search).not.toBe(WS_SEARCH);
    expect(wsText(ORDINARY_SENTINEL).includes(ordinaryPlan.steps[0].edits[0].search)).toBe(true);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
  });

  it("validateSearchReplacePatterns (llm/planner.mjs) records one contentWithheld diagnostic for a protected search_replace target without opening it, whatever it holds", () => {
    const variants = protectedVariants(SENTINEL);
    const roots = rootsHolding(PROTECTED, [variants.once, variants.absent]);
    const [ordinaryRoot] = rootsHolding(ORDINARY, [fileText(ORDINARY_SENTINEL)]);
    const spies = contentSpies();
    const results = roots.map((root) => validatePlannerSearchReplace(root, srPlan(PROTECTED, SEARCH_TEXT), new Set()));
    const protectedTouches = touchesOf(spies, PROTECTED);
    const control = validatePlannerSearchReplace(ordinaryRoot, srPlan(ORDINARY, "  return missingCall;"), new Set());
    const shapes = results.map((r, i) => norm(roots[i], r));
    expect(shapes).toEqual(shapes.map(() => shapes[0]));
    expect(results.map((r) => r.needs_refinement)).toEqual([true, true]);
    expect(results[0].diagnostics.map((d) => [d.path, d.contentWithheld, String(d.message).includes(PROTECTED), String(d.message).includes("protected_directory"), "missingSearch" in d, "suggestion" in d]))
      .toEqual([[PROTECTED, true, true, true, false, false]]);
    expect(JSON.stringify(results)).not.toContain(SENTINEL);
    expect(protectedTouches).toBe(0);
    expect(control.diagnostics.map((d) => [d.path, "missingSearch" in d])).toEqual([[ORDINARY, true]]);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
  });

  it("validateSearchReplacePatterns (llm/planner.mjs) neither reads nor flags a protected edit_file target, for a 1-line or a 600-line file", () => {
    const roots = rootsHolding(PROTECTED, [linesOf(SENTINEL, 1), linesOf(SENTINEL, 600)]);
    const [ordinaryRoot] = rootsHolding(ORDINARY, [linesOf(ORDINARY_SENTINEL, 600)]);
    const spies = contentSpies();
    const results = roots.map((root) => validatePlannerSearchReplace(root, editFilePlan(PROTECTED), new Set()));
    const protectedTouches = touchesOf(spies, PROTECTED);
    const control = validatePlannerSearchReplace(ordinaryRoot, editFilePlan(ORDINARY), new Set());
    expect(results).toEqual([
      { ok: true, needs_refinement: false, diagnostics: [] },
      { ok: true, needs_refinement: false, diagnostics: [] },
    ]);
    expect(protectedTouches).toBe(0);
    expect(control.needs_refinement).toBe(true);
    expect(control.diagnostics.map((d) => [d.path, String(d.message).includes("appears large")])).toEqual([[ORDINARY, true]]);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
  });

  it("judges an absolute in-root step path as its relative form and refuses a step path outside the root, in both validation validators", () => {
    const parent = makeRoot();
    const root = path.join(parent, "proj");
    put(root, ORDINARY, wsText(ORDINARY_SENTINEL));
    put(root, PROTECTED, wsText(SENTINEL));
    put(parent, "outside.txt", wsText(SENTINEL));
    const forms = {
      relativeOrdinary: ORDINARY,
      absoluteOrdinary: path.join(root, ORDINARY),
      relativeProtected: PROTECTED,
      absoluteProtected: path.join(root, PROTECTED),
      absoluteOutside: path.join(parent, "outside.txt"),
      dotDotOutside: "../outside.txt",
    };
    const names = Object.keys(forms);
    const validated = Object.fromEntries(names.map((name) => [name, srPlan(forms[name], WS_SEARCH)]));
    const corrected = Object.fromEntries(names.map((name) => [name, srPlan(forms[name], WS_SEARCH)]));
    const spies = contentSpies();
    for (const name of names) {
      validatePlanSearchReplace(validated[name], root);
      autoCorrectSearchPatterns(corrected[name], root);
    }
    const kinds = (plan) => (plan.validationErrors || []).map((e) => [e.refinementType ?? null, e.contentWithheld === true]);
    const refused = ["relativeProtected", "absoluteProtected", "absoluteOutside", "dotDotOutside"];
    expect(kinds(validated.relativeOrdinary)).toEqual([["whitespace_mismatch", false]]);
    expect(kinds(validated.absoluteOrdinary)).toEqual(kinds(validated.relativeOrdinary));
    expect(refused.map((name) => [validated[name].status, kinds(validated[name])])).toEqual(refused.map(() => ["needs_refinement", [[null, true]]]));
    expect(["relativeProtected", "absoluteProtected"].map((name) => String(validated[name].validationErrors[0].error).includes("protected_directory"))).toEqual([true, true]);
    expect(corrected.relativeOrdinary.steps[0].edits[0].search).not.toBe(WS_SEARCH);
    expect(corrected.absoluteOrdinary.steps[0].edits[0].search).toBe(corrected.relativeOrdinary.steps[0].edits[0].search);
    expect(refused.map((name) => corrected[name].steps[0].edits[0].search)).toEqual(refused.map(() => WS_SEARCH));
    expect(JSON.stringify([validated, corrected])).not.toContain(SENTINEL);
    expect(touchesOf(spies, PROTECTED)).toBe(0);
    expect(touchesOf(spies, "outside.txt")).toBe(0);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
  });

  it("validateSearchReplacePatterns (llm/planner.mjs) refuses a ../ step path outside the root without reading it", () => {
    const parent = makeRoot();
    const root = path.join(parent, "proj");
    put(root, ORDINARY, fileText(ORDINARY_SENTINEL));
    put(parent, "outside.txt", fileText(SENTINEL));
    const spies = contentSpies();
    const result = validatePlannerSearchReplace(root, srPlan("../outside.txt", SEARCH_TEXT), new Set());
    const outsideTouches = touchesOf(spies, "outside.txt");
    const control = validatePlannerSearchReplace(root, srPlan(ORDINARY, SEARCH_TEXT), new Set());
    expect(result.needs_refinement).toBe(true);
    expect(result.diagnostics.map((d) => [d.path, d.contentWithheld, "missingSearch" in d, "suggestion" in d])).toEqual([["../outside.txt", true, false, false]]);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(outsideTouches).toBe(0);
    expect(control).toEqual({ ok: true, needs_refinement: false, diagnostics: [] });
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
  });
});

describe("guard check — protected guard files (AC13)", () => {
  it("quoteIsInFile throws for a protected guard file without opening it, the same whatever it holds, and reads an ordinary file as today", () => {
    const roots = rootsHolding(MCP_PATH, [mcpTexts.holds, mcpTexts.absent]);
    const [ordinaryRoot] = rootsHolding(ORDINARY, [fileText(ORDINARY_SENTINEL)]);
    const spies = contentSpies();
    const messages = roots.map((root) => thrownBy(() => quoteIsInFile(root, MCP_PATH, GUARD_QUOTE)));
    const protectedTouches = touchesOf(spies, MCP_PATH);
    const ordinary = [quoteIsInFile(ordinaryRoot, ORDINARY, SEARCH_TEXT), quoteIsInFile(ordinaryRoot, ORDINARY, "  return missingCall;")];
    const comparable = messages.map((m, i) => (typeof m === "string" ? m.split(roots[i]).join("<root>") : m));
    expect(comparable.map((m) => typeof m)).toEqual(["string", "string"]);
    expect(comparable[1]).toBe(comparable[0]);
    expect([String(comparable[0]).includes(MCP_PATH), String(comparable[0]).includes("protected_basename")]).toEqual([true, true]);
    expect(String(comparable[0])).not.toContain(SENTINEL);
    expect(protectedTouches).toBe(0);
    expect(ordinary).toEqual([true, false]);
    expect(touchesOf(spies, ORDINARY)).toBeGreaterThan(0);
  });

  it("guardCheckIssue, runPlanReadyTool and checkArchGuardReview refuse a review quoting .mcp.json the same whatever it holds, without opening it", async () => {
    const roots = [mcpTexts.holds, mcpTexts.absent].map((text) => guardProject(text));
    const parsed = { data: { targetFiles: [{ path: MCP_PATH, op: "edit" }] } };
    const spies = contentSpies();
    const issues = roots.map((root) => guardCheckIssue(root, GUARD_FIXTURE_ID));
    const archMessages = roots.map((root) => thrownBy(() => checkArchGuardReview(root, parsed, [{ ...GUARD_ENTRY }])));
    const plans = [];
    for (const root of roots) plans.push(await runPlanReadyTool({ projectRoot: root, problemId: GUARD_FIXTURE_ID, projectId: "p" }));
    const protectedTouches = touchesOf(spies, MCP_PATH);
    const issueShapes = issues.map((issue, i) => norm(roots[i], issue));
    const archShapes = archMessages.map((m, i) => (typeof m === "string" ? m.split(roots[i]).join("<root>") : m));
    const guardFailures = plans.map((res) => (res.issues || []).filter((issue) => issue.check === "guard_check_failed"));
    const guardShapes = guardFailures.map((list, i) => norm(roots[i], list));
    expect(issues.map((issue) => [issue?.check, issue?.blocking])).toEqual([["guard_check_failed", true], ["guard_check_failed", true]]);
    expect(issueShapes[1]).toBe(issueShapes[0]);
    expect(archShapes.map((m) => typeof m)).toEqual(["string", "string"]);
    expect(archShapes[1]).toBe(archShapes[0]);
    expect(plans.map((res) => res.ready)).toEqual([false, false]);
    expect(guardFailures.map((list) => list.length)).toEqual([1, 1]);
    expect(guardShapes[1]).toBe(guardShapes[0]);
    expect(JSON.stringify([issues, archMessages, plans])).not.toContain(SENTINEL);
    expect(protectedTouches).toBe(0);
  });
});
