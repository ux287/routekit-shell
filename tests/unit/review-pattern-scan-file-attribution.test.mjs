// backlog.fix.review-pattern-scan-file-attribution: every added line the review scans is attributed to its
// file whatever the machine's git prefix configuration says, a line whose file cannot be decided stays
// unattributed (fail closed), and a block-tier match is block on every path, test files included.
// Real temp git repos under os.tmpdir(); every
// spawnSync carries a timeout. Fixture lines that match a pattern are built at runtime from parts, so no
// line of this file matches a block-tier pattern itself.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getDiff,
  assembleWorkingTreeChange,
  runPatternChecks,
  filterLockfilesFromDiff,
  loadReviewPolicy,
  DEFAULT_SECURITY_PATTERNS,
} from "../../packages/mcp-rks/src/server/review.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GIT_TIMEOUT_MS = 15_000;
const IDENTITY = ["-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "-c", "commit.gpgsign=false"];
const BLOCK_PATTERN = "eval\\(";
const HEUR_PATTERN = "process\\.env\\.";
const TEST_FILE = "tests/unit/attr-fixture.test.mjs";
const SRC_FILE = "src/attr-fixture.mjs";
const UNICODE_FILE = "src/na\u00efve-path.mjs";
const MNEMONIC = { "diff.mnemonicPrefix": "true" };
const NOPREFIX = { "diff.noprefix": "true" };
const CUSTOM = { "diff.srcPrefix": "src-side/", "diff.dstPrefix": "dst-side/" };
const policyOf = (securityPatterns, securityHeuristics) => ({ enforcementPaths: [], securityPatterns, securityHeuristics, antiPatterns: [] });
const BLOCK_POLICY = policyOf([BLOCK_PATTERN], []);
const HEUR_POLICY = policyOf([], [HEUR_PATTERN]);
const BOTH_POLICY = policyOf([BLOCK_PATTERN], [HEUR_PATTERN]);

const blockLine = () => "const r = " + "ev" + "al" + "(input);";
const heurLine = (n) => "const v" + n + " = process" + ".env" + ".HOME;";
const baseMessage = (pattern) => `Potential security issue: pattern "${pattern}" found`;
const blockFinding = (file) => ({ category: "security_issue", severity: "block", file, message: baseMessage(BLOCK_PATTERN) });
const heurFinding = (file, count) => ({
  category: "security_issue",
  severity: "warn",
  file,
  message: count > 1 ? `${baseMessage(HEUR_PATTERN)} (${count} occurrences)` : baseMessage(HEUR_PATTERN),
});
const security = (findings) =>
  findings
    .filter((f) => f.category === "security_issue")
    .map((f) => ({ category: f.category, severity: f.severity, file: f.file ?? null, message: f.message }));
const headerLines = (diff) =>
  diff.split("\n").filter((l) => l.startsWith("diff --git") || l.startsWith("--- ") || l.startsWith("+++ ") || l.startsWith("@@"));

const dirs = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function git(dir, ...args) {
  const r = spawnSync("git", [...IDENTITY, ...args], { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

/** A repo with one base commit, then `config` set locally. `head` is the base commit. */
function makeRepo(config) {
  const dir = tempDir("review-attr-");
  git(dir, "init", "-q");
  put(dir, "base.txt", "base\n");
  git(dir, "add", "base.txt");
  git(dir, "commit", "-q", "-m", "base");
  for (const [key, value] of Object.entries(config)) git(dir, "config", key, value);
  return { dir, head: git(dir, "rev-parse", "HEAD").trim() };
}

/** One untracked file, assembled as the preview assembles it, then scanned. */
function scanUntracked(config, rel, text, policy) {
  const { dir, head } = makeRepo(config);
  put(dir, rel, text);
  const { diff, changedFiles } = assembleWorkingTreeChange(dir, head, [rel]);
  return security(runPatternChecks(diff, changedFiles, policy));
}

describe("review pattern scan file attribution", () => {
  it("AC1: getDiff and assembleWorkingTreeChange pin a/ and b/ prefixes, unquoted paths and five context lines", () => {
    const { dir } = makeRepo({ "core.quotePath": "true", "diff.noprefix": "true" });
    const lines = Array.from({ length: 20 }, (_, i) => String(i + 1));
    put(dir, UNICODE_FILE, lines.join("\n") + "\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "add");
    git(dir, "branch", "staging");
    const stagingCommit = git(dir, "rev-parse", "HEAD").trim();
    lines[9] = "100";
    put(dir, UNICODE_FILE, lines.join("\n") + "\n");
    git(dir, "commit", "-q", "-a", "-m", "edit");
    const ship = getDiff(dir, "staging");
    const preview = assembleWorkingTreeChange(dir, stagingCommit, [UNICODE_FILE]).diff;
    const expected = [`diff --git a/${UNICODE_FILE} b/${UNICODE_FILE}`, `--- a/${UNICODE_FILE}`, `+++ b/${UNICODE_FILE}`, "@@ -5,11 +5,11 @@"];
    expect(ship).toBe(git(dir, "-c", "core.quotePath=false", "diff", "staging...HEAD", "--unified=5", "--src-prefix=a/", "--dst-prefix=b/"));
    expect(headerLines(ship)).toEqual(expected);
    expect(headerLines(preview)).toEqual(expected);
  });

  it("AC2: a block-tier match in an untracked file under diff.mnemonicPrefix or diff.noprefix carries its file and keeps block in a test file and elsewhere", () => {
    const text = blockLine() + "\n";
    const rows = [
      { label: "mnemonicPrefix", rel: TEST_FILE, found: scanUntracked(MNEMONIC, TEST_FILE, text, BLOCK_POLICY) },
      { label: "mnemonicPrefix", rel: SRC_FILE, found: scanUntracked(MNEMONIC, SRC_FILE, text, BLOCK_POLICY) },
      { label: "noprefix", rel: TEST_FILE, found: scanUntracked(NOPREFIX, TEST_FILE, text, BLOCK_POLICY) },
      { label: "noprefix", rel: SRC_FILE, found: scanUntracked(NOPREFIX, SRC_FILE, text, BLOCK_POLICY) },
    ];
    expect(rows).toEqual([
      { label: "mnemonicPrefix", rel: TEST_FILE, found: [blockFinding(TEST_FILE)] },
      { label: "mnemonicPrefix", rel: SRC_FILE, found: [blockFinding(SRC_FILE)] },
      { label: "noprefix", rel: TEST_FILE, found: [blockFinding(TEST_FILE)] },
      { label: "noprefix", rel: SRC_FILE, found: [blockFinding(SRC_FILE)] },
    ]);
  });

  it("AC3: in a git-shaped diff an added line starting ++ is scanned and does not re-attribute later lines", () => {
    const diff = [
      `diff --git a/${SRC_FILE} b/${SRC_FILE}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${SRC_FILE}`,
      "@@ -0,0 +1,3 @@",
      "+++ b/tests/unit/x.test.mjs",
      "+++" + blockLine(),
      "+" + blockLine(),
    ].join("\n") + "\n";
    const found = security(runPatternChecks(diff, [SRC_FILE], BLOCK_POLICY));
    expect(found).toEqual([blockFinding(SRC_FILE), blockFinding(SRC_FILE)]);
  });

  it("AC4: a diff with no diff --git line is attributed as before and every block-tier match keeps block", () => {
    const diff = [
      "+" + blockLine(),
      "+++ b/src/first.mjs",
      "+" + blockLine(),
      "+++ not-a-b-header",
      "+" + blockLine(),
      "+++ b/tests/unit/y.test.mjs",
      "+" + blockLine(),
    ].join("\n");
    const found = security(runPatternChecks(diff, [], BLOCK_POLICY));
    expect(found).toEqual([
      blockFinding(null),
      blockFinding("src/first.mjs"),
      blockFinding(null),
      blockFinding("tests/unit/y.test.mjs"),
    ]);
  });

  it("AC5: a block-tier match keeps block and its file on every test path, the heuristic tier still skips test paths, and the policy defaults are unchanged", () => {
    const empty = tempDir("review-attr-policy-");
    const project = loadReviewPolicy(ROOT);
    const paths = ["tests/a.mjs", "lib/tests/a.mjs", "src/a.test.mjs", "src/a.spec.mjs", "src/__tests__/a.mjs", "src/a.mjs"];
    const blocks = paths.map((p) => security(runPatternChecks(`+++ b/${p}\n+${blockLine()}`, [p], BLOCK_POLICY)));
    const heuristicCounts = paths.map((p) => security(runPatternChecks(`+++ b/${p}\n+${heurLine(1)}`, [p], HEUR_POLICY)).length);
    expect(DEFAULT_SECURITY_PATTERNS).toHaveLength(3);
    expect(loadReviewPolicy(empty).securityPatterns).toEqual([BLOCK_PATTERN, "new Function\\(", ...DEFAULT_SECURITY_PATTERNS]);
    expect(project.securityPatterns).toHaveLength(5);
    expect(project.securityPatterns.slice(0, 2)).toEqual([BLOCK_PATTERN, "new Function\\("]);
    expect(project.securityHeuristics).toContain(HEUR_PATTERN);
    expect(blocks).toEqual(paths.map((p) => [blockFinding(p)]));
    expect(heuristicCounts).toEqual([0, 0, 0, 0, 0, 1]);
  });

  it("AC6: heuristic matches under diff.mnemonicPrefix or diff.noprefix are skipped in a test file and grouped under their file elsewhere", () => {
    const text = [heurLine(1), heurLine(2), heurLine(3)].join("\n") + "\n";
    const rows = [
      { label: "mnemonicPrefix", rel: TEST_FILE, found: scanUntracked(MNEMONIC, TEST_FILE, text, HEUR_POLICY) },
      { label: "mnemonicPrefix", rel: SRC_FILE, found: scanUntracked(MNEMONIC, SRC_FILE, text, HEUR_POLICY) },
      { label: "noprefix", rel: TEST_FILE, found: scanUntracked(NOPREFIX, TEST_FILE, text, HEUR_POLICY) },
      { label: "noprefix", rel: SRC_FILE, found: scanUntracked(NOPREFIX, SRC_FILE, text, HEUR_POLICY) },
    ];
    expect(rows).toEqual([
      { label: "mnemonicPrefix", rel: TEST_FILE, found: [] },
      { label: "mnemonicPrefix", rel: SRC_FILE, found: [heurFinding(SRC_FILE, 3)] },
      { label: "noprefix", rel: TEST_FILE, found: [] },
      { label: "noprefix", rel: SRC_FILE, found: [heurFinding(SRC_FILE, 3)] },
    ]);
  });

  it("AC7: getDiff and assembleWorkingTreeChange give the same pinned headers and the same findings under every prefix config", () => {
    const text = blockLine() + "\n" + heurLine(1) + "\n";
    const files = [SRC_FILE, TEST_FILE];
    const configs = [["mnemonicPrefix", MNEMONIC], ["noprefix", NOPREFIX], ["srcPrefix/dstPrefix", CUSTOM]];
    const headersOf = (diff) => files.map((p) => [`diff --git a/${p} b/${p}`, `+++ b/${p}`].every((want) => diff.split("\n").includes(want)));
    const rows = [];
    for (const [label, config] of configs) {
      const { dir, head } = makeRepo(config);
      git(dir, "branch", "staging");
      for (const rel of files) put(dir, rel, text);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "change");
      const ship = getDiff(dir, "staging");
      const preview = assembleWorkingTreeChange(dir, head, files).diff;
      rows.push({
        label,
        ship: headersOf(ship),
        preview: headersOf(preview),
        shipFindings: security(runPatternChecks(ship, files, BOTH_POLICY)),
        previewFindings: security(runPatternChecks(preview, files, BOTH_POLICY)),
      });
    }
    const findings = [blockFinding(SRC_FILE), blockFinding(TEST_FILE), heurFinding(SRC_FILE, 1)];
    expect(rows).toEqual(configs.map(([label]) => ({ label, ship: [true, true], preview: [true, true], shipFindings: findings, previewFindings: findings })));
  });

  it("AC8: under diff.mnemonicPrefix the header parsers read the assembled diff as under default config", () => {
    const { dir, head } = makeRepo(MNEMONIC);
    put(dir, "package-lock.json", '{ "lockfileVersion": 3 }\n');
    put(dir, SRC_FILE, "export const x = 1;\n");
    const { diff, changedFiles } = assembleWorkingTreeChange(dir, head, ["package-lock.json", SRC_FILE]);
    const filtered = filterLockfilesFromDiff(diff);
    const headerPaths = [...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((m) => m[2]);
    expect(filtered.omittedLockfiles.map((o) => o.path)).toEqual(["package-lock.json"]);
    expect(filtered.diff).toContain(`+++ b/${SRC_FILE}`);
    expect(filtered.diff).not.toContain("lockfileVersion");
    expect([...headerPaths].sort()).toEqual([...changedFiles].sort());
    expect([...headerPaths].sort()).toEqual(["package-lock.json", SRC_FILE].sort());
  });

  it("AC9: a git-shaped section whose file cannot be decided leaves its lines unattributed, so a block-tier match keeps block and a heuristic match is reported", () => {
    const testZ = "tests/unit/z.test.mjs";
    const section = (gitLine, plusLine) =>
      [gitLine, "--- /dev/null", plusLine, "@@ -0,0 +1,2 @@", "+" + blockLine(), "+" + heurLine(1)].join("\n") + "\n";
    const mismatched = section(`diff --git a/${SRC_FILE} b/${SRC_FILE}`, `+++ b/${testZ}`);
    const foreign = section(`diff --git c/${testZ} w/${testZ}`, `+++ w/${testZ}`);
    const decided = section(`diff --git a/${testZ} b/${testZ}`, `+++ b/${testZ}`);
    const undecided = [blockFinding(null), heurFinding(null, 1)];
    expect(security(runPatternChecks(mismatched, [SRC_FILE], BOTH_POLICY))).toEqual(undecided);
    expect(security(runPatternChecks(foreign, [testZ], BOTH_POLICY))).toEqual(undecided);
    expect(security(runPatternChecks(decided, [testZ], BOTH_POLICY))).toEqual([blockFinding(testZ)]);
  });
});
