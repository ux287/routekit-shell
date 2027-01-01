import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHILD_SECTION_LOCKED,
  GUARD_IMPORT_EXEMPT,
  GUARD_PATHS,
  MANAGED_BEGIN,
  MANAGED_END,
  RKS_OWNED_IN_CHILD,
  WEAKER_MESSAGE,
  decideChildGuardClearance,
  decideGuardClearance,
  guardWritesNotCleared,
  isGuardPath,
  isRksOwnedInChild,
  managedBlockChange,
  parseManagedBlock,
} from "../../packages/mcp-rks/src/shared/guard-surface.mjs";
import {
  checkGuardClearance,
  classifyProject,
  guardApprovalKey,
  guardWriteAllowance,
  quoteIsInFile,
  readApprovedKey,
  readGuardReview,
} from "../../packages/mcp-rks/src/shared/guard-review-store.mjs";
import { CLAUDE_MD_MANAGED_BEGIN, CLAUDE_MD_MANAGED_END } from "../../packages/cli/src/project/claude-md-managed.mjs";
import { GENERATED_GUARD_FILES, commitGuardPathsOutsideScope } from "../../packages/mcp-rks/src/shared/guard-surface.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STORY = "backlog.feat.guard-fixture";
const GUARD = "packages/hooks/write/example.mjs";
const TODAY = "if (!allowed) refuse();";

const dirs = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-guard-surface-"));
  dirs.push(root);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  return root;
}

const entry = (over = {}) => ({ file: GUARD, today: TODAY, after: "The refusal stays.", result: "kept", ...over });

// No approval is recorded unless a test says so.
const decide = (over = {}) =>
  decideGuardClearance({
    targetFiles: [{ path: GUARD, op: "edit" }],
    guardReview: [entry()],
    quoteInFile: () => true,
    fileExists: () => true,
    approvedKey: null,
    currentKey: "k",
    ...over,
  });

describe("commit scope predicate (backlog.fix.bare-commit-refuses-guard-paths)", () => {
  const outside = (paths, projectKind, allowedPaths = []) => commitGuardPathsOutsideScope({ paths, projectKind, allowedPaths });
  const NONE = { guardPaths: [], generatedGuardPaths: [] };

  it("GENERATED_GUARD_FILES lists the two generated guard files with their sources and is frozen", () => {
    expect(GENERATED_GUARD_FILES).toEqual([
      { path: ".cursor/hooks.json", source: ".claude/settings.json" },
      { path: ".cursor/rules/rks-shell-dispatcher.mdc", source: "CLAUDE.md" },
    ]);
    expect(Object.isFrozen(GENERATED_GUARD_FILES)).toBe(true);
    expect(GENERATED_GUARD_FILES.every((g) => Object.isFrozen(g))).toBe(true);
    expect(() => GENERATED_GUARD_FILES.push({ path: "x", source: "y" })).toThrow();
    expect(() => { GENERATED_GUARD_FILES[0].path = "x"; }).toThrow();
    expect(GENERATED_GUARD_FILES).toHaveLength(2);
    expect(GENERATED_GUARD_FILES[0].path).toBe(".cursor/hooks.json");
  });

  it("routekit reports every guard path outside an empty scope and no non-guard path", () => {
    const guard = ["CLAUDE.md", ".claude/settings.json", ".rks/project.json", "packages/mcp-rks/src/x.mjs", "package.json"];
    expect(outside(guard, "routekit")).toEqual({ guardPaths: guard, generatedGuardPaths: [] });
    expect(outside(["src/a.mjs", "README.md", "docs/notes.md"], "routekit")).toEqual(NONE);
  });

  it("spellings of a guard path are reported and spellings of a non-guard path are not", () => {
    expect(outside(["./CLAUDE.md"], "routekit").guardPaths).toEqual(["CLAUDE.md"]);
    expect(outside([".Claude/settings.json"], "routekit").guardPaths).toEqual([".Claude/settings.json"]);
    expect(outside(["claude.md"], "routekit").guardPaths).toEqual(["claude.md"]);
    expect(outside(["packages/mcp-rks/src/../src/x.mjs"], "routekit").guardPaths).toEqual(["packages/mcp-rks/src/x.mjs"]);
    expect(outside([".claude\\settings.json"], "routekit").guardPaths).toEqual([".claude/settings.json"]);
    expect(outside(["/abs/root/CLAUDE.md"], "routekit").guardPaths).toEqual(["/abs/root/CLAUDE.md"]);
    expect(outside(["../outside.txt"], "routekit").guardPaths).toEqual(["../outside.txt"]);
    expect(outside(["./a.txt", "src/./a.mjs"], "routekit")).toEqual(NONE);
  });

  it("a declared scope admits only its exact paths", () => {
    const r = outside([".rks/plans/r1.json", ".rks/plans/r2.json", ".rks/project.json"], "routekit", [".rks/plans/r1.json"]);
    expect(r.guardPaths).toEqual([".rks/plans/r2.json", ".rks/project.json"]);
    expect(outside([".rks/plans/r1.json"], "routekit", [".rks/plans/r1.json"])).toEqual(NONE);
    expect(outside([".rks/project.json"], "routekit", [".rks/"]).guardPaths).toEqual([".rks/project.json"]);
    expect(outside([".claude/settings.json"], "routekit", [".claude"]).guardPaths).toEqual([".claude/settings.json"]);
    expect(outside([".RKS/plans/r1.json"], "routekit", [".rks/plans/r1.json"]).guardPaths).toEqual([".RKS/plans/r1.json"]);
  });

  it("generated guard files are reported whatever the declared scope", () => {
    const gen = [".cursor/hooks.json", ".cursor/rules/rks-shell-dispatcher.mdc"];
    expect(outside(gen, "routekit", gen)).toEqual({ guardPaths: gen, generatedGuardPaths: gen });
    expect(outside(["./.cursor/hooks.json", ".Cursor/Hooks.json"], "routekit", [".cursor/hooks.json", ".Cursor/Hooks.json"]))
      .toEqual({ guardPaths: [".cursor/hooks.json", ".Cursor/Hooks.json"], generatedGuardPaths: [".cursor/hooks.json", ".Cursor/Hooks.json"] });
    expect(outside(gen, "child", gen).generatedGuardPaths).toEqual(gen);
    expect(outside(gen, "unknown", gen).generatedGuardPaths).toEqual(gen);
    expect(outside([".cursor/mcp.json"], "routekit", [".cursor/mcp.json"])).toEqual(NONE);
  });

  it("child reports rks-owned paths only", () => {
    const owned = [".cursor/hooks.json", ".rks/project.json", ".claude/settings.json", "packages/mcp-rks/x.mjs"];
    expect(outside(owned, "child").guardPaths).toEqual(owned);
    expect(outside([".cursor/own-tool.json", "CLAUDE.md", "src/a.mjs"], "child")).toEqual(NONE);
  });

  it("child admits a declared plan archive path and nothing else", () => {
    const r = outside([".rks/plans/r1.json", ".rks/project.json"], "child", [".rks/plans/r1.json", ".rks/project.json"]);
    expect(r.guardPaths).toEqual([".rks/project.json"]);
    expect(outside([".rks/plans/r1.json"], "child", [".rks/plans/r1.json"])).toEqual(NONE);
  });

  it("unknown project kind reports every path", () => {
    expect(outside(["README.md"], "unknown").guardPaths).toEqual(["README.md"]);
    expect(outside(["README.md"], undefined, ["README.md"]).guardPaths).toEqual(["README.md"]);
    expect(outside(["README.md"], "routekit")).toEqual(NONE);
  });
});

describe("guard-surface", () => {
  it("a new file in a guard folder is a guard without being listed", () => {
    const folders = GUARD_PATHS.filter((p) => p.endsWith("/"));
    const missed = folders.filter((folder) => !isGuardPath(`${folder}brand/new-file.xyz`));
    expect(folders.length).toBeGreaterThan(0);
    expect(missed).toEqual([]);
    const named = [
      "CLAUDE.md",
      ".claude/skills/ship/SKILL.md",
      ".cursor/hooks.json",
      ".rks/prompts/new.md",
      ".routekit/hooks/new.mjs",
      "packages/hooks/new.mjs",
      "packages/mcp-rks/src/new.mjs",
    ];
    expect(named.filter((p) => !isGuardPath(p))).toEqual([]);
  });

  it("a path that cannot be read, or that hides a guard path, counts as a guard", () => {
    const odd = [null, undefined, 42, "", "  ", "/etc/passwd", "C:\\x", "../x", "src/../.rks/x", "./.claude/x", ".RKS/x", ".rks\\x"];
    expect(odd.filter((p) => !isGuardPath(p))).toEqual([]);
  });

  it("the files that take and route the user's approval are guards", () => {
    const files = [
      "packages/cli/src/cli/guard.js",
      "packages/cli/bin/routekit.js",
      "packages/mcp-rks/src/shared/guard-surface.mjs",
      "packages/mcp-rks/src/shared/guard-review-store.mjs",
    ];
    expect(files.filter((p) => !isGuardPath(p))).toEqual([]);
  });

  it("nothing the story says about itself changes the answer", () => {
    const result = decide({
      targetFiles: [{ path: GUARD, op: "edit", guard: false, desc: "not a guard" }],
      touchesGuard: false,
      guardReview: [],
    });
    expect(result.clear).toBe(false);
    expect(result.files).toEqual([GUARD]);
  });

  it("missing, empty or unreadable targetFiles refuse", () => {
    const results = [undefined, null, [], "src/a.mjs", {}].map((targetFiles) => decide({ targetFiles }));
    expect(results.map((r) => r.clear)).toEqual([false, false, false, false, false]);
    expect(new Set(results.map((r) => r.reason))).toEqual(new Set(["guard_targets_unreadable"]));
    expect(decide({ targetFiles: [{ op: "edit" }], guardReview: [] }).clear).toBe(false);
  });

  it("a story with no guard file is not affected", () => {
    const result = decide({ targetFiles: [{ path: "src/app.js", op: "edit" }, "docs/readme.md"], guardReview: undefined });
    expect(result.clear).toBe(true);
    expect(result.reason).toBe("no_guard_files");
  });

  it("a missing, partial or unproved review entry refuses", () => {
    const cases = [
      { guardReview: undefined },
      { guardReview: [] },
      { guardReview: [entry({ file: "packages/hooks/write/other.mjs" })] },
      { guardReview: [entry({ today: "" })] },
      { guardReview: [entry({ after: " " })] },
      { guardReview: [entry({ result: "fine" })] },
      { guardReview: [entry({ result: undefined })] },
      { quoteInFile: () => false },
      { quoteInFile: undefined },
      { targetFiles: [{ path: GUARD, op: "create" }], guardReview: [entry({ today: "" })] },
      { targetFiles: [{ path: GUARD, op: "create" }], guardReview: [entry({ today: "" })], fileExists: undefined },
    ];
    const reasons = cases.map((c) => decide({ approvedKey: "k", ...c }).reason);
    expect(reasons).toEqual(cases.map(() => "guard_review_incomplete"));
  });

  it("a weaker entry refuses even when everything else is in order", () => {
    const alone = decide({ guardReview: [entry({ result: "weaker" })], approvedKey: "k" });
    const mixed = decide({ guardReview: [entry(), entry({ result: "weaker" })], approvedKey: "k" });
    expect(alone).toMatchObject({ clear: false, reason: "guard_weakened" });
    expect(mixed).toMatchObject({ clear: false, reason: "guard_weakened" });
  });

  it("the weaker refusal says to keep the guard and offers no approval", () => {
    const { message } = decide({ guardReview: [entry({ result: "weaker" })] });
    expect(message).toBe(WEAKER_MESSAGE);
    expect(message).toContain("Keep the refusal");
    expect(message).not.toMatch(/approv/i);
  });

  it("kept, stricter and cannot_tell all wait for the user", () => {
    const unapproved = [
      { approvedKey: null },
      { approvedKey: undefined },
      { approvedKey: "other" },
      { approvedKey: "", currentKey: "" },
      { approvedKey: undefined, currentKey: undefined },
    ];
    const reasons = ["kept", "stricter", "cannot_tell"].flatMap((result) =>
      unapproved.map((c) => decide({ guardReview: [entry({ result })], ...c }).reason),
    );
    expect(reasons).toHaveLength(15);
    expect(new Set(reasons)).toEqual(new Set(["guard_change_needs_user"]));
  });

  it("the approval key changes with the story text, targetFiles, testRequirements and guard review", () => {
    const story = (data = {}, content = "## Problem\n\nText.\n") => ({
      data: {
        targetFiles: [{ path: GUARD, op: "edit" }],
        testRequirements: ["one"],
        arch_guard_review: [JSON.stringify(entry())],
        ...data,
      },
      content,
    });
    const keys = [
      guardApprovalKey(story()),
      guardApprovalKey(story({}, "## Problem\n\nOther text.\n")),
      guardApprovalKey(story({ targetFiles: [{ path: "CLAUDE.md", op: "edit" }] })),
      guardApprovalKey(story({ testRequirements: ["one", "two"] })),
      guardApprovalKey(story({ arch_guard_review: [JSON.stringify(entry({ after: "Something else." }))] })),
    ];
    expect(new Set(keys).size).toBe(5);
    expect(guardApprovalKey(story())).toBe(keys[0]);
  });

  it("a quote counts only when it is whole lines of the file", () => {
    const root = tempRoot();
    fs.writeFileSync(path.join(root, "guard.mjs"), `const a = 1;\n${TODAY}\nrun();\n`);
    expect(quoteIsInFile(root, "guard.mjs", TODAY)).toBe(true);
    expect(quoteIsInFile(root, "guard.mjs", "if (!other) refuse();")).toBe(false);
    expect(quoteIsInFile(root, "guard.mjs", "e")).toBe(false);
    expect(quoteIsInFile(root, "guard.mjs", "\n")).toBe(false);
  });

  it("a review or approval that cannot be read throws instead of reading as empty", () => {
    const root = tempRoot();
    expect(() => readGuardReview(root, STORY)).toThrow();
    const note = ["---", `id: "${STORY}"`, "arch_guard_review:", '  - "not json"', "---", "", "## Problem", ""].join("\n");
    fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), note);
    expect(() => readGuardReview(root, STORY)).toThrow();
    const approvals = path.join(root, ".rks", "state", "guard-approvals");
    fs.mkdirSync(approvals, { recursive: true });
    fs.writeFileSync(path.join(approvals, `${STORY}.json`), "{");
    expect(() => readApprovedKey(root, STORY)).toThrow();
  });

  it("an unverifiable anchor does not affect a story with no guard file", () => {
    const result = decide({ targetFiles: [{ path: "src/app.js", op: "edit" }], guardReview: undefined, anchorError: "no key enrolled" });
    expect(result).toMatchObject({ clear: true, reason: "no_guard_files" });
  });

  it("an unverifiable anchor refuses even a matching approval, and weaker still wins", () => {
    const matching = decide({ approvedKey: "k", currentKey: "k", anchorError: "no key enrolled" });
    const weaker = decide({ guardReview: [entry({ result: "weaker" })], approvedKey: "k", anchorError: "no key enrolled" });
    expect(matching).toMatchObject({ clear: false, reason: "guard_approval_unverifiable" });
    expect(weaker).toMatchObject({ clear: false, reason: "guard_weakened" });
  });

  it("a multi-line quote counts only when its lines are consecutive and one holds a letter or digit", () => {
    const root = tempRoot();
    fs.writeFileSync(path.join(root, "guard.mjs"), "function gate() {\n  if (!allowed) {\n    refuse();\n  }\n}\n");
    expect(quoteIsInFile(root, "guard.mjs", "  if (!allowed) {\n    refuse();")).toBe(true);
    expect(quoteIsInFile(root, "guard.mjs", "    refuse();\n  if (!allowed) {")).toBe(false);
    expect(quoteIsInFile(root, "guard.mjs", "function gate() {\n    refuse();")).toBe(false);
    expect(quoteIsInFile(root, "guard.mjs", "  }\n}")).toBe(false);
  });

  it("every path the amendment names is in GUARD_PATHS and is a guard, and a new file under each named folder is a guard", () => {
    const named = [
      "scripts/lib/spawn-managed.mjs",
      "scripts/gitleaks-pin.json",
      "packages/telemetry/src/export.mjs",
      "packages/mcp-rks/bin/",
      "packages/mcp-rks/package.json",
      "packages/cli/package.json",
      "package.json",
      ".mcp.json",
      ".github/workflows/",
      "scripts/sync-hooks.mjs",
      "scripts/install-git-hooks.mjs",
      "scripts/vendor-project.mjs",
      "scripts/vendor-rks.sh",
      "scripts/guardrails/",
      "packages/cli/src/project/",
      "packages/cli/src/plugin/",
      "packages/cli/src/provenance/",
      "packages/cli/src/cli/dispatch.js",
      "packages/rag/package.json",
      "packages/rag/src/index.mjs",
      "packages/rag/src/tools.mjs",
      "packages/rag/src/capability-token.mjs",
      "packages/rag/src/capability-profiles.mjs",
      "packages/telemetry/package.json",
      "packages/telemetry/src/redact.mjs",
      "packages/telemetry/src/index.mjs",
      "packages/telemetry/src/storage.mjs",
      "packages/cli/src/rag/config.mjs",
    ];
    // 25 -> 28 (QA, 2026-12-14): AC35 names packages/telemetry/src/index.mjs and storage.mjs (ARCH
    // finding E) and packages/cli/src/rag/config.mjs (off-rail build finding 1: rag-context.mjs:5
    // imports it by a relative path that leaves the walked folders).
    expect(named).toHaveLength(28);
    expect(isGuardPath("packages/cli/src/rag/config.mjs")).toBe(true);
    expect(named.filter((p) => !GUARD_PATHS.includes(p))).toEqual([]);
    expect(named.filter((p) => !isGuardPath(p))).toEqual([]);
    const folders = named.filter((p) => p.endsWith("/"));
    expect(folders).toHaveLength(6);
    expect(folders.filter((f) => !isGuardPath(`${f}brand/new-file.xyz`))).toEqual([]);
    // The named files are exact entries, not folders: a sibling is not a guard.
    const siblings = ["scripts/other.mjs", "scripts/lib/other.mjs", "packages/rag/src/reranker.mjs", "packages/telemetry/src/collector.mjs", "packages/cli/src/cli/other.js", "packages/cli/src/rag/other.mjs"];
    expect(siblings.filter((p) => isGuardPath(p))).toEqual([]);
  });

  it("every entry GUARD_PATHS held before the amendment is still in it", () => {
    const before = [
      "CLAUDE.md",
      ".claude/",
      ".cursor/",
      ".rks/",
      ".routekit/",
      "packages/hooks/",
      "packages/mcp-rks/src/",
      "packages/cli/src/cli/guard.js",
      "packages/cli/bin/routekit.js",
      "templates/",
    ];
    expect(before.filter((p) => !GUARD_PATHS.includes(p))).toEqual([]);
    expect(GUARD_PATHS.length).toBeGreaterThanOrEqual(before.length + 28);
  });

  it("the gate-called RAG and redaction modules are never exempt, and every exempt entry has a reason", () => {
    const forbidden = [
      "@routekit/rag",
      "@routekit/rag/tools",
      "@routekit/rag/capability-token",
      "@routekit/rag/capability-profiles",
      "@routekit/telemetry/redact",
      // Concatenated so no "/" directly precedes the word export, which the heavy-module guard's
      // static-clause scan would read as an export-from clause.
      "@routekit/telemetry/" + "export",
    ];
    const specifiers = GUARD_IMPORT_EXEMPT.map((e) => e.specifier);
    expect(GUARD_IMPORT_EXEMPT.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => forbidden.includes(s))).toEqual([]);
    // The concatenated entry above still holds the exact specifier (QA, AC2).
    expect(forbidden).toContain(["@routekit", "telemetry", "export"].join("/"));
    expect(GUARD_IMPORT_EXEMPT.filter((e) => typeof e.specifier !== "string" || e.specifier.trim() === "")).toEqual([]);
    expect(GUARD_IMPORT_EXEMPT.filter((e) => typeof e.reason !== "string" || e.reason.trim() === "")).toEqual([]);
  });

  it("RKS_OWNED_IN_CHILD is the listed set and every entry is a guard in a routekit copy", () => {
    // AC46 as a whole: rks's three .cursor/ files in place of the .cursor/ folder (user decision
    // 2026-12-14), and both vitest configs (ARCH version-2 finding E(a)).
    const expected = [
      ".routekit/",
      ".rks/",
      ".claude/",
      ".cursor/mcp.json",
      ".cursor/hooks.json",
      ".cursor/rules/rks-dispatcher.mdc",
      ".codex/",
      ".vscode/mcp.json",
      ".mcp.json",
      "routekit/",
      "tools/routekit-shell/",
      "scripts/vitest-runner.mjs",
      "scripts/lib/spawn-managed.mjs",
      "vitest.config.unit.mjs",
      "vitest.config.base.mjs",
      "packages/mcp-rks/",
    ];
    expect(expected).toHaveLength(16);
    expect([...RKS_OWNED_IN_CHILD].sort()).toEqual([...expected].sort());
    expect(RKS_OWNED_IN_CHILD).not.toContain("CLAUDE.md");
    expect(RKS_OWNED_IN_CHILD).not.toContain(".cursor/");
    expect(expected.filter((p) => !isGuardPath(p))).toEqual([]);
    const folders = expected.filter((p) => p.endsWith("/"));
    expect(folders.filter((f) => !isGuardPath(`${f}brand/new-file.xyz`))).toEqual([]);
  });

  it("in a child every rks-owned file is refused and the message gives both routes and no approval command", () => {
    const owned = RKS_OWNED_IN_CHILD.flatMap((e) => (e.endsWith("/") ? [e, `${e}brand/new-file.xyz`] : [e]));
    const results = owned.map((p) => ({ p, r: decideChildGuardClearance({ targetFiles: [{ path: p, op: "edit" }] }) }));
    expect(results.filter(({ r }) => r.clear !== false || r.reason !== "guard_change_in_child")).toEqual([]);
    expect(results.filter(({ p, r }) => !r.message.includes(p))).toEqual([]);
    const mixed = decideChildGuardClearance({ targetFiles: [{ path: ".rks/a.md", op: "edit" }, "src/app.js", { path: ".mcp.json", op: "edit" }] });
    expect(mixed.files).toEqual([".rks/a.md", ".mcp.json"]);
    expect(mixed.message).toContain("local copy of routekit");
    expect(mixed.message).toContain("rks-core");
    expect(mixed.message).not.toContain("routekit guard approve");
  });

  it("in a child the child's own files and CLAUDE.md are cleared with no review", () => {
    const own = decideChildGuardClearance({
      targetFiles: ["src/app.js", "package.json", ".github/workflows/ci.yml", "templates/x.md", { path: "CLAUDE.md", op: "edit" }],
    });
    expect(own).toMatchObject({ clear: true, reason: "no_guard_files" });
    const unreadable = [undefined, null, []].map((targetFiles) => decideChildGuardClearance({ targetFiles }).reason);
    expect(unreadable).toEqual(["guard_targets_unreadable", "guard_targets_unreadable", "guard_targets_unreadable"]);
  });

  it("in a child only rks's three .cursor/ files are rks-owned, and the child's other .cursor/ files are its own", () => {
    const three = [".cursor/mcp.json", ".cursor/hooks.json", ".cursor/rules/rks-dispatcher.mdc"];
    const spellings = [".Cursor/MCP.json", ".cursor/./hooks.json", ".CURSOR/rules/RKS-Dispatcher.mdc"];
    const childOwn = [
      ".cursor/rules/team.mdc",
      ".cursor/rules/rks-dispatcher.mdc.bak",
      ".cursor/environment.json",
      ".cursor/brand/new-file.xyz",
      ".cursor/",
    ];
    expect([...three, ...spellings].filter((p) => !isRksOwnedInChild(p))).toEqual([]);
    expect(childOwn.filter((p) => isRksOwnedInChild(p))).toEqual([]);
    const refused = three.map((p) => ({ p, r: decideChildGuardClearance({ targetFiles: [{ path: p, op: "edit" }] }) }));
    expect(refused.filter(({ r }) => r.clear !== false || r.reason !== "guard_change_in_child")).toEqual([]);
    expect(refused.filter(({ p, r }) => !r.message.includes(p))).toEqual([]);
    const own = decideChildGuardClearance({ targetFiles: [{ path: ".cursor/rules/team.mdc", op: "edit" }, ".cursor/environment.json"] });
    expect(own).toMatchObject({ clear: true, reason: "no_guard_files" });
  });

  it("in a routekit copy every .cursor/ path is still a guard", () => {
    expect(GUARD_PATHS).toContain(".cursor/");
    const paths = [".cursor/rules/team.mdc", ".cursor/environment.json", ".cursor/brand/new-file.xyz"];
    expect(paths.filter((p) => !isGuardPath(p))).toEqual([]);
    const result = decide({ targetFiles: [{ path: ".cursor/rules/team.mdc", op: "edit" }], guardReview: [] });
    expect(result).toMatchObject({ clear: false, reason: "guard_review_incomplete" });
  });

  it("guardWritesNotCleared names only rks's three .cursor/ files in a child and every .cursor/ path in a routekit copy", () => {
    const paths = [".cursor/rules/team.mdc", ".cursor/hooks.json", ".cursor/environment.json"];
    expect(guardWritesNotCleared({ paths, projectKind: "child", allowedGuardFiles: [] })).toEqual([".cursor/hooks.json"]);
    expect(guardWritesNotCleared({ paths, projectKind: "routekit", allowedGuardFiles: [] })).toEqual(paths);
  });

  it("classifyProject decides routekit or child from the server root and the marker file, never from frameworkProject", () => {
    expect(classifyProject(REPO)).toBe("routekit");
    const marked = tempRoot();
    fs.mkdirSync(path.join(marked, "packages", "mcp-rks"), { recursive: true });
    fs.writeFileSync(path.join(marked, "packages", "mcp-rks", "package.json"), "{}\n");
    const plain = tempRoot();
    expect(classifyProject(marked)).toBe("routekit");
    expect(classifyProject(plain)).toBe("child");
    for (const [root, frameworkProject] of [[marked, false], [plain, true]]) {
      fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
      fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "x", frameworkProject }));
    }
    expect(classifyProject(marked)).toBe("routekit");
    expect(classifyProject(plain)).toBe("child");
    const missing = path.join(os.tmpdir(), `rks-no-such-root-${process.pid}-${Date.now()}`);
    expect(() => classifyProject(missing)).toThrow();
    expect(() => checkGuardClearance(missing, STORY)).toThrow();
  });

  it("guardWritesNotCleared allows only the approved guard files of a routekit copy", () => {
    const paths = [".rks/x", "packages/hooks/a.mjs", "src/app.js", "CLAUDE.md"];
    expect(guardWritesNotCleared({ paths, projectKind: "routekit", allowedGuardFiles: ["packages/hooks/a.mjs"] })).toEqual([".rks/x", "CLAUDE.md"]);
    expect(guardWritesNotCleared({ paths, projectKind: "child", allowedGuardFiles: [".rks/x"] })).toEqual([".rks/x"]);
    expect(guardWritesNotCleared({ paths, projectKind: "other", allowedGuardFiles: paths })).toEqual(paths);
    expect(guardWritesNotCleared({ paths, allowedGuardFiles: paths })).toEqual(paths);
    const unreadable = [null, "", "../x"];
    expect(guardWritesNotCleared({ paths: unreadable, projectKind: "routekit", allowedGuardFiles: [] })).toEqual(unreadable);
    expect(guardWritesNotCleared({ paths: unreadable, projectKind: "child", allowedGuardFiles: [] })).toEqual(unreadable);
  });

  it("guardWriteAllowance grants files only to a user-approved story in a routekit copy", () => {
    const approved = { clear: true, reason: "user_approved", projectKind: "routekit", files: ["packages/mcp-rks/src/x.mjs"] };
    expect(guardWriteAllowance(approved)).toEqual(["packages/mcp-rks/src/x.mjs"]);
    const none = [
      { clear: true, reason: "no_guard_files", projectKind: "routekit", files: [] },
      { ...approved, projectKind: "child" },
      { ...approved, clear: false, reason: "guard_change_needs_user" },
      undefined,
    ];
    expect(none.map((c) => guardWriteAllowance(c))).toEqual([[], [], [], []]);
  });

  it("the waiting refusal says which approval state it found, and every state refuses", () => {
    const states = ["missing", "signature_invalid", "stale"].map((approvalRecord) => decide({ approvalRecord }));
    expect(states.map((s) => s.reason)).toEqual(["guard_change_needs_user", "guard_change_needs_user", "guard_change_needs_user"]);
    expect(states.map((s) => s.clear)).toEqual([false, false, false]);
    expect(states.map((s) => s.approvalRecord)).toEqual(["missing", "signature_invalid", "stale"]);
    expect(new Set(states.map((s) => s.message)).size).toBe(3);
    expect(decide({ approvalRecord: "bogus" }).approvalRecord).toBe("unknown");
    expect(decide().approvalRecord).toBe("unknown");
  });

  it("the waiting refusal names the security key's PIN and touch for every approval state", () => {
    for (const approvalRecord of ["missing", "signature_invalid", "stale", "bogus"]) {
      const res = decide({ approvalRecord });
      expect(res.reason).toBe("guard_change_needs_user");
      expect(res.message).toContain("PIN");
      expect(res.message).toContain("touch");
    }
  });

  it("the waiting refusal keeps the literal routekit guard approve <storyId> placeholder", () => {
    expect(decide({ approvalRecord: "missing" }).message).toContain("`routekit guard approve <storyId>`");
  });

  it("the signature_invalid state text names PIN and touch, and the four state texts differ", () => {
    const head = (approvalRecord) => decide({ approvalRecord }).message.split("The user must read it")[0];
    const invalid = head("signature_invalid");
    expect(invalid).toContain("PIN");
    expect(invalid).toContain("touch");
    const heads = ["missing", "signature_invalid", "stale", "bogus"].map(head);
    expect(new Set(heads).size).toBe(4);
  });

  it("the wording change keeps every refusal reason and state name, and only a matching approval clears", () => {
    const states = ["missing", "signature_invalid", "stale", "bogus"].map((approvalRecord) => decide({ approvalRecord }));
    expect(states.map((s) => s.clear)).toEqual([false, false, false, false]);
    expect(states.map((s) => s.reason)).toEqual(Array(4).fill("guard_change_needs_user"));
    expect(states.map((s) => s.approvalRecord)).toEqual(["missing", "signature_invalid", "stale", "unknown"]);
    expect(decide({ approvedKey: "k1", currentKey: "k1" }).clear).toBe(true);
  });

  it("in a routekit copy CLAUDE.md is still a whole-file guard", () => {
    expect(isGuardPath("CLAUDE.md")).toBe(true);
    const result = decide({ targetFiles: [{ path: "CLAUDE.md", op: "edit" }], guardReview: [] });
    expect(result).toMatchObject({ clear: false, reason: "guard_review_incomplete" });
  });

  it("managedBlockChange refuses any change to the rks-managed block and allows changes outside it", () => {
    const B = MANAGED_BEGIN;
    const E = MANAGED_END;
    const base = `# Mine\n\n${B}\nrks rule one\nrks rule two\n${E}\n\nmy rule\n`;
    expect(managedBlockChange(base, base.replace("my rule", "my other rule"))).toBe(null);
    expect(managedBlockChange(base, `${B}\nrks rule one\nrks rule two\n${E}\n\n# Mine\n\nmy rule\n`)).toBe(null);
    expect(managedBlockChange(null, "# Mine\n")).toBe(null);
    expect(managedBlockChange(base, base.replace("rks rule one", "rks rule One"))).toBe("managed_block_changed");
    expect(managedBlockChange(base, `# Mine\n\nrks rule one\n${B}\nrks rule two\n${E}\n\nmy rule\n`)).toBe("managed_block_changed");
    expect(managedBlockChange(base, `# Mine\n\n${B}\nrks rule one\n${E}\nrks rule two\n\nmy rule\n`)).toBe("managed_block_changed");
    expect(managedBlockChange(base, "# Mine\n\nmy rule\n")).toBe("managed_block_removed");
    expect(managedBlockChange("# Mine\n", base)).toBe("managed_block_added");
    expect(managedBlockChange(null, base)).toBe("managed_block_added");
  });

  it("a boundary that cannot be parsed before or after is refused", () => {
    const B = MANAGED_BEGIN;
    const E = MANAGED_END;
    const good = `${B}\nx\n${E}\n`;
    const malformed = [
      `${B}\n${B}\nx\n${E}\n`,
      `${B}\nx\n${E}\n${E}\n`,
      `${E}\nx\n${B}\n`,
      `${B}\nx\n`,
      `x\n${E}\n`,
      `  ${B}\nx\n${E}\n`,
      `${B}\nx\n${E}\n<!-- rks-managed:begin -->\n`,
    ];
    expect(malformed.map((t) => parseManagedBlock(t).malformed === true)).toEqual(malformed.map(() => true));
    expect(malformed.map((t) => managedBlockChange(t, good))).toEqual(malformed.map(() => "boundary_unparseable_before"));
    expect(malformed.map((t) => managedBlockChange(good, t))).toEqual(malformed.map(() => "boundary_unparseable_after"));
  });

  it("the boundary markers are the ones routekit project upgrade uses", () => {
    expect(MANAGED_BEGIN).toBe(CLAUDE_MD_MANAGED_BEGIN);
    expect(MANAGED_END).toBe(CLAUDE_MD_MANAGED_END);
    expect([...CHILD_SECTION_LOCKED]).toEqual(["CLAUDE.md"]);
  });

  it("the guard-write check reads git itself, never through getUncommittedFiles", () => {
    const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
    expect(read("packages/mcp-rks/src/shared/guard-surface.mjs")).not.toContain("getUncommittedFiles");
    expect(read("packages/mcp-rks/src/shared/guard-review-store.mjs")).not.toContain("getUncommittedFiles");
    // 7 calls at @f328a6f9b (exec.mjs lines 1248, 1257, 2006, 2038, 2275, 2299, 2320). The change adds none.
    const exec = read("packages/mcp-rks/src/server/exec.mjs");
    expect([...exec.matchAll(/getUncommittedFiles\(/g)]).toHaveLength(7);
  });

  it("a targetFiles entry with no path key refuses guard_targets_unreadable, naming its index and keys", () => {
    const result = decide({ targetFiles: [{ file: "src/a.mjs" }], guardReview: [] });
    expect(result.clear).toBe(false);
    expect(result.reason).toBe("guard_targets_unreadable");
    expect(result.message).toMatch(/\bentry 0\b[^\n]*\bfile\b/i);
    expect(result.files ?? []).not.toContain("undefined");
  });

  it("in a child a targetFiles entry with no path key refuses guard_targets_unreadable, not guard_change_in_child", () => {
    const result = decideChildGuardClearance({ targetFiles: [{ file: "src/a.mjs" }] });
    expect(result.clear).toBe(false);
    expect(result.reason).toBe("guard_targets_unreadable");
    expect(result.message).toMatch(/\bentry 0\b[^\n]*\bfile\b/i);
    expect(result.message).not.toContain("undefined");
    expect(String(result.files ?? [])).not.toContain("undefined");
  });

  it("a null, numeric, empty-path or numeric-path entry refuses in both project kinds, even beside valid entries", () => {
    const lists = [[null], [42], [{ path: "" }], [{ path: 42 }], [{ path: "src/app.js", op: "edit" }, { file: "src/b.mjs" }]];
    const routekit = lists.map((targetFiles) => decide({ targetFiles, guardReview: [] }));
    const child = lists.map((targetFiles) => decideChildGuardClearance({ targetFiles }));
    const expected = lists.map(() => ({ clear: false, reason: "guard_targets_unreadable" }));
    expect(routekit.map(({ clear, reason }) => ({ clear, reason }))).toEqual(expected);
    expect(child.map(({ clear, reason }) => ({ clear, reason }))).toEqual(expected);
  });

  it("a string or path-keyed guard entry keeps the refusal it gets today", () => {
    const reasons = {
      incomplete: decide({ guardReview: [] }).reason,
      weakened: decide({ guardReview: [entry({ result: "weaker" })] }).reason,
      needsUser: decide({ guardReview: [entry()] }).reason,
      unverifiable: decide({ guardReview: [entry()], anchorError: "no key enrolled" }).reason,
      stringGuard: decide({ targetFiles: [GUARD], guardReview: [] }).reason,
      absolute: decide({ targetFiles: ["/etc/passwd"], guardReview: [] }).reason,
      child: decideChildGuardClearance({ targetFiles: [{ path: ".rks/prompts/governor-qa.md", op: "edit" }] }).reason,
      childAbsolute: decideChildGuardClearance({ targetFiles: ["/etc/passwd"] }).reason,
    };
    expect(reasons).toEqual({
      incomplete: "guard_review_incomplete",
      weakened: "guard_weakened",
      needsUser: "guard_change_needs_user",
      unverifiable: "guard_approval_unverifiable",
      stringGuard: "guard_review_incomplete",
      absolute: "guard_review_incomplete",
      child: "guard_change_in_child",
      childAbsolute: "guard_change_in_child",
    });
  });

  it("string and path-keyed entries that touch no guard still clear with no_guard_files", () => {
    const routekit = decide({ targetFiles: [{ path: "src/app.js", op: "edit" }, "docs/readme.md"], guardReview: undefined });
    const child = decideChildGuardClearance({ targetFiles: ["src/app.js", { path: "docs/readme.md", op: "edit" }] });
    expect({ clear: routekit.clear, reason: routekit.reason }).toEqual({ clear: true, reason: "no_guard_files" });
    expect({ clear: child.clear, reason: child.reason }).toEqual({ clear: true, reason: "no_guard_files" });
  });

  it("no guard decision reads the run folder, the plan archive or telemetry", () => {
    const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
    const exempted = [
      "runDir",
      ".rks/runs",
      ".rks/plans",
      ".rks/telemetry",
      ".rks/state/interventions.jsonl",
      ".rks/test-runner-debug.json",
      ".rks/test-runner-full-output.txt",
    ];
    for (const rel of ["packages/mcp-rks/src/shared/guard-review-store.mjs", "packages/mcp-rks/src/shared/guard-approval-verify.mjs"]) {
      const src = read(rel);
      expect(exempted.filter((p) => src.includes(p)), rel).toEqual([]);
    }
    const exec = read("packages/mcp-rks/src/server/exec.mjs");
    const inner = exec.slice(exec.indexOf("async function runExecToolInner("));
    const baselineLine = inner.indexOf("const preCommandBaseline = ");
    expect(baselineLine).toBeGreaterThan(-1);
    const firstCall = (name) => inner.indexOf(`${name}(`);
    expect(firstCall("checkGuardClearance")).toBeGreaterThan(-1);
    expect(firstCall("guardWriteAllowance")).toBeGreaterThan(-1);
    expect(firstCall("classifyProject")).toBeGreaterThan(-1);
    expect(firstCall("checkGuardClearance")).toBeLessThan(baselineLine);
    expect(firstCall("guardWriteAllowance")).toBeLessThan(baselineLine);
    expect(firstCall("classifyProject")).toBeLessThan(baselineLine);
  });
});

// backlog.feat.guard-review-gate-reports-every-missing-file: one refusal names every guard target
// without a complete review entry, and the set of stories refused does not change.
describe("guard review gate reports every missing file", () => {
  const A = "packages/hooks/write/a.mjs";
  const C = "packages/hooks/write/c.mjs";
  const fourTargets = [
    { path: A, op: "edit" },
    { path: "src/app.js", op: "edit" },
    { path: GUARD, op: "edit" },
    { path: C, op: "edit" },
  ];
  const onlyToday = (_file, quote) => quote === TODAY;
  const throwsFor = (bad) => (file, quote) => {
    if (file === bad) throw new Error("content withheld: protected path");
    return quote === TODAY;
  };
  const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
  const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  // HOME, USERPROFILE and XDG_CONFIG_HOME point under os.tmpdir() for every test; tempRoot() is removed by the file's afterEach.
  const isolateHome = () => {
    const home = tempRoot();
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    return home;
  };
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("names every guard target without a complete entry, in targetFiles order", () => {
    isolateHome();
    const result = decide({
      targetFiles: fourTargets,
      guardReview: [entry(), entry({ file: C, today: "This line is not in the file." })],
      quoteInFile: onlyToday,
    });
    expect(result.clear).toBe(false);
    expect(result.reason).toBe("guard_review_incomplete");
    expect(result.files).toEqual([A, C]);
  });

  it("the guard_review_incomplete message names every listed file", () => {
    isolateHome();
    const result = decide({ targetFiles: fourTargets, guardReview: [entry()], quoteInFile: onlyToday });
    expect(result.files).toEqual([A, C]);
    expect(result.message).toContain(A);
    expect(result.message).toContain(C);
    expect(result.message).toBe(`ARCH has not compared this story with these 2 guard files as they are today: ${A}, ${C}. Re-run /arch.`);
  });

  it("a complete entry is never listed, and a fully reviewed story is not refused guard_review_incomplete", () => {
    isolateHome();
    const partial = decide({ targetFiles: fourTargets, guardReview: [entry(), entry({ file: A })], quoteInFile: onlyToday });
    expect(partial.reason).toBe("guard_review_incomplete");
    expect(partial.files).toEqual([C]);
    expect(partial.files).not.toContain(GUARD);
    // Positive control: every guard target reviewed, so the refusal moves on to the user's approval.
    const full = decide({ targetFiles: fourTargets, guardReview: [entry(), entry({ file: A }), entry({ file: C })], quoteInFile: onlyToday });
    expect(full.reason).not.toBe("guard_review_incomplete");
    expect(full).toMatchObject({ clear: false, reason: "guard_change_needs_user" });
  });

  it("a weaker entry keeps guard_weakened and the same result lists the incomplete targets", () => {
    isolateHome();
    const result = decide({ targetFiles: fourTargets, guardReview: [entry({ result: "weaker" })], quoteInFile: onlyToday });
    expect(result).toMatchObject({ clear: false, reason: "guard_weakened" });
    expect(result.files).toEqual([GUARD]);
    expect(result.incompleteFiles).toEqual([A, C]);
    expect(result.message.startsWith(WEAKER_MESSAGE)).toBe(true);
    expect(result.message).toContain(A);
    expect(result.message).toContain(C);
  });

  it("every fixture refused today is refused with the same reason", () => {
    isolateHome();
    const fixtures = {
      missingEntry: decide({ guardReview: [] }),
      quoteNotInFile: decide({ quoteInFile: () => false }),
      weaker: decide({ guardReview: [entry({ result: "weaker" })] }),
      missingTargets: decide({ targetFiles: undefined }),
      emptyTargets: decide({ targetFiles: [] }),
      manyMissing: decide({ targetFiles: fourTargets, guardReview: [] }),
    };
    const seen = Object.fromEntries(Object.entries(fixtures).map(([k, r]) => [k, { clear: r.clear, reason: r.reason }]));
    expect(seen).toEqual({
      missingEntry: { clear: false, reason: "guard_review_incomplete" },
      quoteNotInFile: { clear: false, reason: "guard_review_incomplete" },
      weaker: { clear: false, reason: "guard_weakened" },
      missingTargets: { clear: false, reason: "guard_targets_unreadable" },
      emptyTargets: { clear: false, reason: "guard_targets_unreadable" },
      manyMissing: { clear: false, reason: "guard_review_incomplete" },
    });
  });

  it("a single incomplete target keeps the single-file message, and a weaker refusal with every entry complete keeps WEAKER_MESSAGE", () => {
    isolateHome();
    const single = decide({ guardReview: [] });
    expect(single.files).toEqual([GUARD]);
    expect(single.message).toBe(`ARCH has not compared this story with ${GUARD} as it is today. Re-run /arch.`);
    const weaker = decide({ guardReview: [entry({ result: "weaker" })] });
    expect(weaker.reason).toBe("guard_weakened");
    expect(weaker.message).toBe(WEAKER_MESSAGE);
    expect(weaker.incompleteFiles).toEqual([]);
    expect(weaker.uncheckedFiles).toEqual([]);
  });

  it("a throwing quote check under guard_weakened is reported in uncheckedFiles with its error, and still throws without a weaker entry", () => {
    isolateHome();
    const targets = [{ path: A, op: "edit" }, { path: GUARD, op: "edit" }];
    const weaker = decide({ targetFiles: targets, guardReview: [entry({ file: A }), entry({ result: "weaker" })], quoteInFile: throwsFor(A) });
    expect(weaker).toMatchObject({ clear: false, reason: "guard_weakened" });
    expect(weaker.files).toEqual([GUARD]);
    expect(weaker.incompleteFiles).toEqual([]);
    expect(weaker.uncheckedFiles).toEqual([{ file: A, error: "content withheld: protected path" }]);
    expect(weaker.message.startsWith(WEAKER_MESSAGE)).toBe(true);
    expect(weaker.message).toContain(`The guard check for ${A} could not run (content withheld: protected path).`);
    expect(() => decide({ targetFiles: targets, guardReview: [entry({ file: A }), entry()], quoteInFile: throwsFor(A) })).toThrow(/content withheld/);
  });

  it("a first incomplete target followed by a throwing quote check now throws, and guardCheckIssue refuses it as guard_check_failed", async () => {
    const home = isolateHome();
    const { guardCheckIssue } = await import("../../packages/mcp-rks/src/shared/guard-review-store.mjs");
    // A has no entry; GUARD's entry reaches the quote check, which throws (a protected path).
    const targets = [{ path: A, op: "edit" }, { path: GUARD, op: "edit" }];
    const run = () => decide({ targetFiles: targets, guardReview: [entry()], quoteInFile: throwsFor(GUARD) });
    expect(run).toThrow(/content withheld/);
    const issue = guardCheckIssue(home, STORY, run);
    expect(issue).toMatchObject({ check: "guard_check_failed", blocking: true, files: [] });
  });

  it("guardCheckIssue carries incompleteFiles and uncheckedFiles from a guard_weakened refusal and adds neither otherwise", async () => {
    const home = isolateHome();
    const { guardCheckIssue } = await import("../../packages/mcp-rks/src/shared/guard-review-store.mjs");
    const weakened = decide({ targetFiles: fourTargets, guardReview: [entry({ result: "weaker" })], quoteInFile: onlyToday });
    const issue = guardCheckIssue(home, STORY, () => ({ ...weakened, projectKind: "routekit" }));
    expect(issue).toMatchObject({ check: "guard_weakened", blocking: true, files: [GUARD], incompleteFiles: [A, C] });
    const incomplete = decide({ targetFiles: fourTargets, guardReview: [], quoteInFile: onlyToday });
    const plain = guardCheckIssue(home, STORY, () => ({ ...incomplete, projectKind: "routekit" }));
    expect(plain).toMatchObject({ check: "guard_review_incomplete", blocking: true, files: [A, GUARD, C] });
    expect(Object.hasOwn(plain, "incompleteFiles")).toBe(false);
    expect(Object.hasOwn(plain, "uncheckedFiles")).toBe(false);
    // uncheckedFiles is copied with each error passed through displaySafe.
    const targets = [{ path: A, op: "edit" }, { path: GUARD, op: "edit" }];
    const unchecked = decide({ targetFiles: targets, guardReview: [entry({ file: A }), entry({ result: "weaker" })], quoteInFile: throwsFor(A) });
    const carried = guardCheckIssue(home, STORY, () => ({ ...unchecked, projectKind: "routekit" }));
    expect(carried).toMatchObject({ check: "guard_weakened", blocking: true, files: [GUARD], incompleteFiles: [] });
    expect(carried.uncheckedFiles).toEqual([{ file: A, error: "content withheld: protected path" }]);
    const controlChars = guardCheckIssue(home, STORY, () => ({ ...unchecked, uncheckedFiles: [{ file: A, error: "line one\nline two" }], projectKind: "routekit" }));
    expect(controlChars.uncheckedFiles).toEqual([{ file: A, error: "line one\\u{0a}line two" }]);
  });
});
