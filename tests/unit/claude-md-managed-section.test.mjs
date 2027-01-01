import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_MD_MANAGED_BEGIN,
  CLAUDE_MD_MANAGED_END,
  RKS_DISPATCHER_RULES_REL,
  RKS_DISPATCHER_RULES_HEADER,
  refreshManagedSection,
  refreshRksDispatcherRules,
  rksDispatcherRulesWarning,
  stripManagedSection,
  containsRksManagedHeading,
} from "../../packages/cli/src/project/claude-md-managed.mjs";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";
import * as shellRootModule from "../../packages/cli/src/project/shell-root.mjs";
import * as dispatchModule from "../../packages/cli/src/cli/dispatch.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const REAL_TEMPLATE = fs.readFileSync(path.join(REPO_ROOT, "templates/base/CLAUDE.md"), "utf8");

const created = [];
const tmp = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  created.push(d);
  return d;
};
afterEach(() => {
  while (created.length) fs.rmSync(created.pop(), { recursive: true, force: true });
});
const write = (root, rel, content) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");

const TPL = ["# CLAUDE.md", "", CLAUDE_MD_MANAGED_BEGIN, "rules v2 for __PROJECT_ID__", CLAUDE_MD_MANAGED_END, ""].join("\n");
const TPL_CALC = TPL.replace(/__PROJECT_ID__/g, "calc");
const PREFIX = ["# CLAUDE.md", "", "user preamble"].join("\n") + "\n";
const SUFFIX = "\n" + ["", "## My own rules", "keep me", ""].join("\n");
const marked = (body) => PREFIX + [CLAUDE_MD_MANAGED_BEGIN, body, CLAUDE_MD_MANAGED_END].join("\n") + SUFFIX;

function makeChild(claudeMd) {
  const root = tmp("rks-cmd-child-");
  write(root, ".rks/project.json", JSON.stringify({ id: "calc", rksVersion: "0.59.6" }, null, 2) + "\n");
  write(root, ".mcp.json", "{}\n");
  write(root, ".claude/settings.json", JSON.stringify({ hooks: {} }, null, 2) + "\n");
  if (claudeMd !== undefined) write(root, "CLAUDE.md", claudeMd);
  return root;
}
function makeShell(template = TPL) {
  const shell = tmp("rks-cmd-shell-");
  write(shell, ".routekit/hooks-manifest.json", "{}\n");
  if (template !== null) write(shell, "templates/base/CLAUDE.md", template);
  return shell;
}
const notARepoGit = () => () => {
  throw new Error("fatal: not a git repository");
};
function deps(to = "0.59.7") {
  return {
    readRksVersion: () => to,
    syncProject: () => [],
    repinMcpServer: () => ({ ok: true, changed: false, argsChanged: false, envRootChanges: [] }),
    migrateChildSettingsHookPaths: () => false,
    ensureHookRegistration: () => ({ changed: false }),
    mergeRksPermissionAllow: () => ({ changed: false, reason: "unchanged", added: [], addedAsk: [] }),
    migrateConfig: () => ({ ok: true, applied: [], noOp: true }),
    seedVitestFiles: () => ({ created: [], templateMissing: [] }),
    installProvenanceWorkflow: () => ({ written: [], skipped: [] }),
    now: () => "TS",
    git: notARepoGit(),
  };
}
const upgrade = (root, shell, d = deps(), opts) =>
  upgradeProject({ projectRoot: root, projectId: "calc", shellRoot: shell, opts }, d);
const claudeEntries = (r) => r.reconciled.filter((e) => e.startsWith("CLAUDE.md"));

describe("refreshManagedSection (pure)", () => {
  it("replaces only the marked lines and keeps every byte outside them", () => {
    const r = refreshManagedSection(marked("rules v1"), TPL_CALC);
    expect(r.status).toBe("refreshed");
    expect(r.content).toBe(marked("rules v2 for calc"));
    expect(r.content.startsWith(PREFIX)).toBe(true);
    expect(r.content.endsWith(SUFFIX)).toBe(true);
  });

  it("returns unchanged when the section already matches the template", () => {
    const current = marked("rules v2 for calc");
    const r = refreshManagedSection(current, TPL_CALC);
    expect(r.status).toBe("unchanged");
    expect(r.content).toBe(current);
  });

  it("returns unmarked and the input unchanged when the file has no markers", () => {
    const r = refreshManagedSection("MY CUSTOM CLAUDE\n", TPL_CALC);
    expect(r.status).toBe("unmarked");
    expect(r.content).toBe("MY CUSTOM CLAUDE\n");
  });

  it("returns malformed and the input unchanged for two begins, two ends, begin only, end only, or end before begin", () => {
    const B = CLAUDE_MD_MANAGED_BEGIN;
    const E = CLAUDE_MD_MANAGED_END;
    const cases = [
      [B, "x", B, "y", E].join("\n"),
      [B, "x", E, "y", E].join("\n"),
      ["pre", B, "x"].join("\n"),
      ["pre", "x", E].join("\n"),
      [E, "x", B].join("\n"),
    ];
    // Assert once outside any loop (an assertion only inside a braced loop body is a blocking static-analysis finding).
    const results = cases.map((current) => refreshManagedSection(current, TPL_CALC));
    expect(results.map((r) => r.status)).toEqual(["malformed", "malformed", "malformed", "malformed", "malformed"]);
    expect(results.map((r) => r.content)).toEqual(cases);
  });

  it("returns template_unmarked and the input unchanged when the template has no markers", () => {
    const current = marked("rules v1");
    const r = refreshManagedSection(current, "# CLAUDE.md\n\nno markers here\n");
    expect(r.status).toBe("template_unmarked");
    expect(r.content).toBe(current);
  });
});

describe("templates/base/CLAUDE.md managed-section markers", () => {
  it("has exactly one begin and one end marker, title outside, every rule section inside", () => {
    const lines = REAL_TEMPLATE.split("\n");
    const begins = lines.flatMap((l, i) => (l.trim() === CLAUDE_MD_MANAGED_BEGIN ? [i] : []));
    const ends = lines.flatMap((l, i) => (l.trim() === CLAUDE_MD_MANAGED_END ? [i] : []));
    expect(begins).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(begins[0]).toBeLessThan(ends[0]);
    const title = lines.findIndex((l) => l.trim() === "# CLAUDE.md");
    expect(title).toBeGreaterThanOrEqual(0);
    expect(title).toBeLessThan(begins[0]);
    const headings = lines.flatMap((l, i) => (l.startsWith("## ") ? [i] : []));
    expect(headings.length).toBeGreaterThan(0);
    expect(lines[headings[0]]).toBe("## Behavioral Rules");
    expect(lines.some((l) => l === "## Telemetry")).toBe(true);
    for (const h of headings) {
      expect(h).toBeGreaterThan(begins[0]);
      expect(h).toBeLessThan(ends[0]);
    }
  });

  it("a seeded child CLAUDE.md carries both markers with the projectId substituted", () => {
    // A legacy seed (attach no longer writes one): whole template, __PROJECT_ID__ replaced.
    const seeded = REAL_TEMPLATE.replace(/__PROJECT_ID__/g, "seeded-child");
    const lines = seeded.split("\n").map((l) => l.trim());
    expect(lines).toContain(CLAUDE_MD_MANAGED_BEGIN);
    expect(lines).toContain(CLAUDE_MD_MANAGED_END);
    expect(seeded).not.toContain("__PROJECT_ID__");
    expect(seeded).toContain("seeded-child");
  });
});

// ─── backlog.feat.every-child-dispatcher-rules-in-claude-rules ──────────────────────────────────

const RULES_REL = RKS_DISPATCHER_RULES_REL;
const rulesPath = (root) => path.join(root, ...RULES_REL.split("/"));
const B = CLAUDE_MD_MANAGED_BEGIN;
const E = CLAUDE_MD_MANAGED_END;
/** The rules file the shell template `tpl` renders for projectId calc. */
const rulesFor = (tpl) => {
  const lines = tpl.replace(/__PROJECT_ID__/g, "calc").split("\n");
  const body = lines.slice(lines.indexOf(B) + 1, lines.indexOf(E));
  return [RKS_DISPATCHER_RULES_HEADER, "", ...body].join("\n") + "\n";
};
// The AC6 fixture stripped: the marker lines and the lines between them removed, every other byte kept.
const STRIPPED = PREFIX + SUFFIX.slice(1);
const STALE_SEED = TPL_CALC.replace("rules v2 for calc", "rules v1 for calc");
// A shell template whose managed section carries a "## " heading (AC7 no_marker_rks_headings).
const TPL_HEADED = ["# CLAUDE.md", "", B, "## Behavioral Rules", "rules v2 for __PROJECT_ID__", E, ""].join("\n");
const claudeWarnings = (r) => r.warnings.filter((w) => w.includes("CLAUDE.md"));
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
/** deps whose copyFile throws for the child's root CLAUDE.md source and copies every other file. */
const failingCopyDeps = (root, d = deps()) => ({
  ...d,
  copyFile: (src, dest) => {
    if (path.resolve(src) === path.resolve(root, "CLAUDE.md")) throw new Error("simulated disk full");
    fs.copyFileSync(src, dest);
  },
});

describe("stripManagedSection (pure)", () => {
  it("removes the markers and the lines between them and reports no_marker or malformed otherwise", () => {
    expect(stripManagedSection(marked("rules v1"))).toEqual({ state: "ok", content: STRIPPED });
    expect(stripManagedSection("MY CUSTOM CLAUDE\n")).toEqual({ state: "no_marker", content: "MY CUSTOM CLAUDE\n" });
    const bad = [[B, "x"].join("\n"), ["x", E].join("\n"), [E, "x", B].join("\n"), [B, B, E].join("\n")];
    expect(bad.map((t) => stripManagedSection(t).state)).toEqual(["malformed", "malformed", "malformed", "malformed"]);
  });

  it("containsRksManagedHeading sees only a heading from inside the template markers", () => {
    const shell = makeShell(TPL_HEADED);
    expect(containsRksManagedHeading("x\n  ## Behavioral Rules  \n", { projectId: "calc", shellRoot: shell })).toBe(true);
    expect(containsRksManagedHeading("## Something else\n", { projectId: "calc", shellRoot: shell })).toBe(false);
    expect(containsRksManagedHeading("## Behavioral Rules\n", { projectId: "calc", shellRoot: makeShell(null) })).toBe(false);
  });

  it("the rules file substitutes a projectId containing replacement patterns literally", () => {
    const shell = makeShell(`# T\n${B}\nid: __PROJECT_ID__\n${E}\n`);
    const child = tmp("child");
    const r = refreshRksDispatcherRules({ projectRoot: child, projectId: "p$&q", shellRoot: shell });
    expect(r.written).toBe(true);
    expect(fs.readFileSync(rulesPath(child), "utf8")).toContain("id: p$&q");
  });
});

describe("upgradeProject — ordinary child rules file", () => {
  // AC3
  it("wet upgrade writes the rules file and reports written", () => {
    const root = makeChild();
    const r = upgrade(root, makeShell());
    expect(r.ok).toBe(true);
    expect(r.rksDispatcherRules).toMatchObject({ status: "written", written: true, path: RULES_REL });
    expect(fs.readFileSync(rulesPath(root), "utf8")).toBe(rulesFor(TPL));
    expect(r.reconciled).toContain(`${RULES_REL} (rks Dispatcher rules written)`);
    expect(r.claudeMd).toBeUndefined();
    expect(exists(root, "CLAUDE.md")).toBe(false);
  });

  it("a template change is rewritten and a second upgrade reports the rules file unchanged", () => {
    const root = makeChild();
    const shell = makeShell();
    upgrade(root, shell, deps("0.59.7"));
    const tpl2 = TPL.replace("rules v2 for __PROJECT_ID__", "rules v3 for __PROJECT_ID__");
    write(shell, "templates/base/CLAUDE.md", tpl2);
    const r2 = upgrade(root, shell, deps("0.59.8"));
    expect(r2.rksDispatcherRules.status).toBe("written");
    expect(fs.readFileSync(rulesPath(root), "utf8")).toBe(rulesFor(tpl2));
    const r3 = upgrade(root, shell, deps("0.59.9"));
    expect(r3.rksDispatcherRules).toMatchObject({ status: "unchanged", written: false });
    expect(fs.readFileSync(rulesPath(root), "utf8")).toBe(rulesFor(tpl2));
    expect(r3.reconciled.filter((e) => e.includes(RULES_REL))).toEqual([]);
  });

  it("dry-run reports would_write and writes no rules file", () => {
    const absent = makeChild();
    const rAbsent = upgrade(absent, makeShell(), deps(), { dryRun: true });
    expect(rAbsent.rksDispatcherRules.status).toBe("would_write");
    expect(fs.existsSync(rulesPath(absent))).toBe(false);
    const stale = makeChild();
    write(stale, RULES_REL, "stale rules\n");
    const rStale = upgrade(stale, makeShell(), deps(), { dryRun: true });
    expect(rStale.rksDispatcherRules.status).toBe("would_write");
    expect(rStale.reconciled).toContain(`write ${RULES_REL} (rks Dispatcher rules)`);
    expect(read(stale, RULES_REL)).toBe("stale rules\n");
  });

  it("a missing or unmarked shell template reports template_missing or template_unmarked and writes no rules file", () => {
    const cases = [
      { template: null, status: "template_missing" },
      { template: "# CLAUDE.md\n\nno markers here\n", status: "template_unmarked" },
    ].flatMap(({ template, status }) =>
      [false, true].map((dryRun) => {
        const root = makeChild();
        const r = upgrade(root, makeShell(template), deps(), { dryRun });
        return {
          ok: r.ok,
          status: r.rksDispatcherRules.status,
          want: status,
          file: fs.existsSync(rulesPath(root)),
          warned: r.warnings.includes(rksDispatcherRulesWarning(status)),
        };
      }),
    );
    expect(cases.map((c) => c.status)).toEqual(cases.map((c) => c.want));
    expect(cases.every((c) => c.ok === true && c.file === false && c.warned === true)).toBe(true);
  });
});

describe("upgradeProject — ordinary child root CLAUDE.md retirement", () => {
  // AC5
  it("deletes a root CLAUDE.md identical to the current rks render", () => {
    const root = makeChild(TPL_CALC);
    const r = upgrade(root, makeShell());
    expect(r.ok).toBe(true);
    expect(exists(root, "CLAUDE.md")).toBe(false);
    expect(r.claudeMdCleanup).toEqual({ path: "CLAUDE.md", action: "deleted", tracked: null, matchesRksRender: true, reason: "rks_render" });
    expect(claudeEntries(r)).toHaveLength(1);
    expect(fs.readFileSync(rulesPath(root), "utf8")).toBe(rulesFor(TPL));
  });

  it("deletes an rks seed whose marked section is stale", () => {
    const root = makeChild(STALE_SEED);
    const r = upgrade(root, makeShell());
    expect(exists(root, "CLAUDE.md")).toBe(false);
    expect(r.claudeMdCleanup).toMatchObject({ action: "deleted", reason: "rks_render", tracked: null, matchesRksRender: true });
  });

  // AC6
  it("strips the marked section from a user-edited root CLAUDE.md and keeps every other byte", () => {
    const root = makeChild(marked("rules v1"));
    const r = upgrade(root, makeShell());
    expect(read(root, "CLAUDE.md")).toBe(STRIPPED);
    expect(r.claudeMdCleanup).toEqual({
      path: "CLAUDE.md",
      action: "stripped",
      tracked: null,
      matchesRksRender: false,
      reason: "user_content_outside_markers",
    });
    expect(claudeEntries(r)).toHaveLength(1);
  });

  it("strips a CRLF root CLAUDE.md without introducing an LF-only line ending", () => {
    const crlf = marked("rules v1").replace(/\n/g, "\r\n");
    const root = makeChild(crlf);
    const r = upgrade(root, makeShell());
    const after = read(root, "CLAUDE.md");
    expect(r.claudeMdCleanup.action).toBe("stripped");
    expect(after).toBe(STRIPPED.replace(/\n/g, "\r\n"));
    expect(/(^|[^\r])\n/.test(after)).toBe(false);
  });

  // AC7
  it("keeps an unmarked root CLAUDE.md holding an rks managed heading with a warning naming the rules file and no add-markers advice", () => {
    const text = "# My project\n\n## Behavioral Rules\nan old unmarked copy\n";
    const root = makeChild(text);
    const r = upgrade(root, makeShell(TPL_HEADED));
    expect(read(root, "CLAUDE.md")).toBe(text);
    expect(r.claudeMdCleanup).toMatchObject({ action: "kept", reason: "no_marker_rks_headings", tracked: null });
    expect(r.warnings.some((w) => w.includes("CLAUDE.md") && w.includes(RULES_REL))).toBe(true);
    expect(r.warnings.filter((w) => w.includes("rks-managed:begin"))).toEqual([]);
  });

  it("keeps an unmarked root CLAUDE.md without rks managed headings silently", () => {
    const root = makeChild("MY CUSTOM CLAUDE\n");
    const r = upgrade(root, makeShell(TPL_HEADED));
    expect(read(root, "CLAUDE.md")).toBe("MY CUSTOM CLAUDE\n");
    expect(r.claudeMdCleanup).toMatchObject({ action: "kept", reason: "no_marker", tracked: null });
    expect(claudeWarnings(r)).toEqual([]);
    expect(r.warnings.filter((w) => w.includes("rks-managed:begin"))).toEqual([]);
  });

  it("keeps a malformed-marker root CLAUDE.md byte-identical with a warning", () => {
    const fixtures = [
      ["# C", B, "x", ""].join("\n"),
      ["# C", "x", E, ""].join("\n"),
      ["# C", E, "x", B, ""].join("\n"),
    ];
    const results = fixtures.map((text) => {
      const root = makeChild(text);
      const r = upgrade(root, makeShell());
      return {
        same: read(root, "CLAUDE.md") === text,
        action: r.claudeMdCleanup.action,
        reason: r.claudeMdCleanup.reason,
        warned: r.warnings.some((w) => w.includes("CLAUDE.md") && w.includes(RULES_REL)),
      };
    });
    expect(results).toEqual(fixtures.map(() => ({ same: true, action: "kept", reason: "malformed_markers", warned: true })));
  });

  // AC8
  it("dry-run reports would_delete, would_strip and kept and changes no root CLAUDE.md", () => {
    const fixtures = [
      { text: TPL_CALC, shell: TPL, action: "would_delete" },
      { text: marked("rules v1"), shell: TPL, action: "would_strip" },
      { text: "# My project\n\n## Behavioral Rules\nold\n", shell: TPL_HEADED, action: "kept" },
    ];
    const results = fixtures.map(({ text, shell }) => {
      const root = makeChild(text);
      const r = upgrade(root, makeShell(shell), deps(), { dryRun: true });
      return { action: r.claudeMdCleanup.action, same: read(root, "CLAUDE.md") === text, entries: claudeEntries(r).length };
    });
    expect(results).toEqual(fixtures.map(({ action }) => ({ action, same: true, entries: 0 })));
  });

  // AC9
  it("a second upgrade after delete or strip changes nothing and warns nothing", () => {
    const shell = makeShell();
    const deleted = makeChild(TPL_CALC);
    upgrade(deleted, shell, deps("0.59.7"));
    const d2 = upgrade(deleted, shell, deps("0.59.8"));
    expect(exists(deleted, "CLAUDE.md")).toBe(false);
    expect(d2.claudeMdCleanup.action).toBe("absent");
    expect(claudeWarnings(d2)).toEqual([]);

    const stripped = makeChild(marked("rules v1"));
    upgrade(stripped, shell, deps("0.59.7"));
    const s2 = upgrade(stripped, shell, deps("0.59.8"));
    expect(read(stripped, "CLAUDE.md")).toBe(STRIPPED);
    expect(s2.claudeMdCleanup).toMatchObject({ action: "kept", reason: "no_marker" });
    expect(claudeWarnings(s2)).toEqual([]);
    expect(claudeEntries(s2)).toEqual([]);
  });

  // AC16
  it("backs up the pre-strip root CLAUDE.md before stripping", () => {
    const prior = marked("rules v1");
    const root = makeChild(prior);
    const r = upgrade(root, makeShell());
    expect(r.claudeMdCleanup.action).toBe("stripped");
    expect(r.backupPath).toBeTruthy();
    const dir = path.isAbsolute(r.backupPath) ? r.backupPath : path.join(root, r.backupPath);
    expect(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8")).toBe(prior);
  });

  it("a failed CLAUDE.md backup copy keeps the root CLAUDE.md with reason backup_failed and one warning", () => {
    const results = [TPL_CALC, marked("rules v1")].map((text) => {
      const root = makeChild(text);
      const r = upgrade(root, makeShell(), failingCopyDeps(root));
      return {
        same: read(root, "CLAUDE.md") === text,
        action: r.claudeMdCleanup.action,
        backupFailed: r.claudeMdCleanup.reason.startsWith("backup_failed:"),
        claudeWarnings: claudeWarnings(r).length,
        otherFilesBackedUp: Boolean(r.backupPath) && fs.existsSync(path.join(r.backupPath, ".mcp.json")),
      };
    });
    expect(results).toEqual([
      { same: true, action: "kept", backupFailed: true, claudeWarnings: 1, otherFilesBackedUp: true },
      { same: true, action: "kept", backupFailed: true, claudeWarnings: 1, otherFilesBackedUp: true },
    ]);
  });

  // AC18
  it("--no-backup keeps a strip candidate and a non-git delete candidate, wet and dry-run", () => {
    const results = [false, true].flatMap((dryRun) =>
      [
        { text: marked("rules v1"), reason: "no_backup", tracked: null },
        { text: TPL_CALC, reason: "no_backup_no_git", tracked: null },
      ].map(({ text, reason, tracked }) => {
        const root = makeChild(text);
        const r = upgrade(root, makeShell(), deps(), { noBackup: true, dryRun });
        return {
          same: read(root, "CLAUDE.md") === text,
          action: r.claudeMdCleanup.action,
          reason: r.claudeMdCleanup.reason,
          tracked: r.claudeMdCleanup.tracked,
          want: { reason, tracked },
          warned: r.warnings.some((w) => w.includes("CLAUDE.md") && w.includes("--no-backup")),
          backupPath: r.backupPath,
        };
      }),
    );
    expect(results.map((x) => ({ reason: x.reason, tracked: x.tracked }))).toEqual(results.map((x) => x.want));
    expect(results.every((x) => x.same && x.action === "kept" && x.warned && x.backupPath === null)).toBe(true);
  });

  // AC19
  it("every claudeMdCleanup is a Retirement outcomes table row", () => {
    const EXACT = new Set([
      "not applicable: this project is the rks shell itself",
      "not_present",
      "no_marker",
      "no_marker_rks_headings",
      "malformed_markers",
      "template_missing",
      "template_unmarked",
      "rks_render",
      "no_backup_tracked_rks_render",
      "no_backup_no_git",
      "no_backup_untracked",
      "user_content_outside_markers",
      "no_backup",
      "backup_missing",
      "write_unverified",
    ]);
    const PREFIXES = ["unreadable: ", "render_failed: ", "lookup_failed: ", "delete_failed: ", "backup_failed: ", "strip_failed: ", "rules_file_"];
    const isRow = (reason) => EXACT.has(reason) || PREFIXES.some((p) => reason.startsWith(p));
    const run = (text, { shell = TPL, opts, failCopy = false } = {}) => {
      const root = makeChild(text);
      const d = failCopy ? failingCopyDeps(root) : deps();
      return upgrade(root, makeShell(shell), d, opts).claudeMdCleanup;
    };
    const cleanups = [
      run(undefined),
      run(TPL_CALC),
      run(STALE_SEED),
      run(marked("rules v1")),
      run(marked("rules v1").replace(/\n/g, "\r\n")),
      run("# P\n\n## Behavioral Rules\nold\n", { shell: TPL_HEADED }),
      run("MY CUSTOM CLAUDE\n"),
      run([B, "x", ""].join("\n")),
      run([E, "x", B, ""].join("\n")),
      run(TPL_CALC, { opts: { dryRun: true } }),
      run(marked("rules v1"), { opts: { dryRun: true } }),
      run(TPL_CALC, { opts: { noBackup: true } }),
      run(marked("rules v1"), { opts: { noBackup: true } }),
      run(TPL_CALC, { failCopy: true }),
      run(marked("rules v1"), { failCopy: true }),
      run(marked("rules v1"), { shell: null }),
      run(marked("rules v1"), { shell: "# CLAUDE.md\n\nno markers here\n" }),
    ];
    expect(cleanups).toHaveLength(17);
    expect(cleanups.filter((c) => !c || !isRow(c.reason))).toEqual([]);
    expect(cleanups.filter((c) => c.tracked !== null)).toEqual([]);
  });

  // AC20
  it("a marked root CLAUDE.md is kept when the rules file template is missing", () => {
    const prior = marked("rules v1");
    const root = makeChild(prior);
    const r = upgrade(root, makeShell(null));
    expect(r.ok).toBe(true);
    expect(fs.existsSync(rulesPath(root))).toBe(false);
    expect(read(root, "CLAUDE.md")).toBe(prior);
    expect(r.rksDispatcherRules.status).toBe("template_missing");
    expect(r.claudeMdCleanup).toMatchObject({ action: "kept", reason: "rules_file_template_missing", tracked: null });
    expect(r.warnings.some((w) => w.startsWith("root CLAUDE.md") && w.includes(RULES_REL))).toBe(true);
  });

  it("report.preserved still contains CLAUDE.md", () => {
    const root = makeChild(marked("rules v1"));
    const r = upgrade(root, makeShell());
    expect(r.preserved).toContain("CLAUDE.md");
  });
});

describe("upgradeProject — rks shell checkout is not applicable", () => {
  const SHELL_REASON = "not applicable: this project is the rks shell itself";
  const shellCheckout = (claudeMd) => {
    const root = makeChild(claudeMd);
    write(root, "packages/mcp-rks/package.json", JSON.stringify({ name: "@routekit/mcp-rks", version: "1.0.0" }) + "\n");
    return root;
  };

  // AC13
  it("a shell checkout gets no rules file and no root CLAUDE.md cleanup, wet or dry-run", () => {
    const results = [false, true].flatMap((dryRun) =>
      [TPL_CALC, marked("rules v1"), "MY CUSTOM CLAUDE\n"].map((text) => {
        const root = shellCheckout(text);
        const r = upgrade(root, makeShell(), deps(), { dryRun });
        return {
          rulesFile: fs.existsSync(rulesPath(root)),
          same: read(root, "CLAUDE.md") === text,
          rules: r.rksDispatcherRules.status,
          action: r.claudeMdCleanup.action,
          reason: r.claudeMdCleanup.reason,
          warnings: r.warnings.filter((w) => w.includes("CLAUDE.md") || w.includes(RULES_REL)),
          entries: claudeEntries(r),
        };
      }),
    );
    const want = { rulesFile: false, same: true, rules: "not_applicable", action: "not_applicable", reason: SHELL_REASON, warnings: [], entries: [] };
    expect(results).toHaveLength(6);
    expect(results).toEqual(results.map(() => want));
  });

  // AC14
  it("a projectRoot equal to shellRoot is not applicable", () => {
    const shellLike = () => {
      const shell = makeShell();
      write(shell, ".rks/project.json", JSON.stringify({ id: "calc", rksVersion: "0.59.6" }, null, 2) + "\n");
      write(shell, ".mcp.json", "{}\n");
      write(shell, ".claude/settings.json", JSON.stringify({ hooks: {} }, null, 2) + "\n");
      write(shell, "CLAUDE.md", TPL_CALC);
      return shell;
    };
    const results = [false, true].map((dryRun) => {
      const shell = shellLike();
      const r = upgrade(shell, shell, deps(), { dryRun });
      return {
        marker: fs.existsSync(path.join(shell, "packages", "mcp-rks", "package.json")),
        rulesFile: fs.existsSync(rulesPath(shell)),
        same: read(shell, "CLAUDE.md") === TPL_CALC,
        rules: r.rksDispatcherRules.status,
        action: r.claudeMdCleanup.action,
      };
    });
    expect(results).toEqual([
      { marker: false, rulesFile: false, same: true, rules: "not_applicable", action: "not_applicable" },
      { marker: false, rulesFile: false, same: true, rules: "not_applicable", action: "not_applicable" },
    ]);
  });
});

describe("shell-root.mjs", () => {
  // AC15
  it("isRksShellRoot and SHELL_MARKER_REL agree across shell-root.mjs and dispatch.js", () => {
    expect(shellRootModule.SHELL_MARKER_REL).toBe(path.join("packages", "mcp-rks", "package.json"));
    expect(dispatchModule.SHELL_MARKER_REL).toBe(shellRootModule.SHELL_MARKER_REL);
    expect(dispatchModule.isRksShellRoot).toBe(shellRootModule.isRksShellRoot);
    const marker = (content) => {
      const root = tmp("rks-shell-root-");
      if (content !== null) write(root, shellRootModule.SHELL_MARKER_REL, content);
      return root;
    };
    const roots = [
      marker(JSON.stringify({ name: "@routekit/mcp-rks" })),
      marker(JSON.stringify({ name: "@someone/else" })),
      marker(null),
      marker("{ not json"),
    ];
    expect(roots.map((r) => shellRootModule.isRksShellRoot(r))).toEqual([true, false, false, false]);
    expect(roots.map((r) => dispatchModule.isRksShellRoot(r))).toEqual([true, false, false, false]);
    expect(shellRootModule.RKS_SHELL_NOT_APPLICABLE_REASON).toBe("not applicable: this project is the rks shell itself");
  });
});
