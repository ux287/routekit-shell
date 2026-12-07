import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_MD_MANAGED_BEGIN,
  CLAUDE_MD_MANAGED_END,
  refreshManagedSection,
  refreshClaudeMdManagedSection,
  claudeMdManagedWarning,
} from "../../packages/cli/src/project/claude-md-managed.mjs";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";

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

describe("claudeMdManagedWarning", () => {
  it("warns for unmarked, malformed, template_missing and template_unmarked, and is null for every other status", () => {
    expect(claudeMdManagedWarning("unmarked")).toContain("rks-managed:begin");
    expect(claudeMdManagedWarning("unmarked")).toContain("rks-managed:end");
    expect(claudeMdManagedWarning("malformed")).toContain("malformed");
    expect(claudeMdManagedWarning("template_missing")).toContain("templates/base/CLAUDE.md");
    expect(claudeMdManagedWarning("template_unmarked")).toContain("templates/base/CLAUDE.md");
    expect(claudeMdManagedWarning("template_unmarked")).toContain("rks-managed");
    expect(claudeMdManagedWarning("absent")).toBeNull();
    expect(claudeMdManagedWarning("unchanged")).toBeNull();
    expect(claudeMdManagedWarning("refreshed")).toBeNull();
    expect(claudeMdManagedWarning("would_refresh")).toBeNull();
  });

  it("the unmarked adoption warning prints both marker lines exactly as the matcher requires them", () => {
    const w = claudeMdManagedWarning("unmarked");
    expect(w).toContain(CLAUDE_MD_MANAGED_BEGIN);
    expect(w).toContain(CLAUDE_MD_MANAGED_END);
  });

  it("substitutes a projectId containing replacement patterns literally", () => {
    const shell = tmp("shell");
    const child = tmp("child");
    fs.mkdirSync(path.join(shell, "templates", "base"), { recursive: true });
    fs.writeFileSync(
      path.join(shell, "templates", "base", "CLAUDE.md"),
      `# T\n${CLAUDE_MD_MANAGED_BEGIN}\nid: __PROJECT_ID__\n${CLAUDE_MD_MANAGED_END}\n`,
    );
    fs.writeFileSync(path.join(child, "CLAUDE.md"), `# C\n${CLAUDE_MD_MANAGED_BEGIN}\nold\n${CLAUDE_MD_MANAGED_END}\n`);
    const r = refreshClaudeMdManagedSection({ projectRoot: child, projectId: "p$&q", shellRoot: shell });
    expect(r.written).toBe(true);
    expect(fs.readFileSync(path.join(child, "CLAUDE.md"), "utf8")).toContain("id: p$&q");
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
    // Mirrors ensureClaudeMd (private in bootstrap.mjs): whole template, __PROJECT_ID__ replaced.
    const seeded = REAL_TEMPLATE.replace(/__PROJECT_ID__/g, "seeded-child");
    const lines = seeded.split("\n").map((l) => l.trim());
    expect(lines).toContain(CLAUDE_MD_MANAGED_BEGIN);
    expect(lines).toContain(CLAUDE_MD_MANAGED_END);
    expect(seeded).not.toContain("__PROJECT_ID__");
    expect(seeded).toContain("seeded-child");
  });
});

describe("refreshClaudeMdManagedSection (file)", () => {
  it("returns absent and does not create CLAUDE.md", () => {
    const root = tmp("rks-cmd-file-");
    const r = refreshClaudeMdManagedSection({ projectRoot: root, projectId: "calc", shellRoot: makeShell() });
    expect(r.status).toBe("absent");
    expect(r.written).toBe(false);
    expect(fs.existsSync(path.join(root, "CLAUDE.md"))).toBe(false);
  });

  it("writes the refreshed section, substitutes the projectId, and reports written true", () => {
    const root = tmp("rks-cmd-file-");
    write(root, "CLAUDE.md", marked("rules v1"));
    const r = refreshClaudeMdManagedSection({ projectRoot: root, projectId: "calc", shellRoot: makeShell() });
    expect(r.status).toBe("refreshed");
    expect(r.written).toBe(true);
    expect(read(root, "CLAUDE.md")).toBe(marked("rules v2 for calc"));
  });

  it("with dryRun reports would_refresh, written false, and leaves the file byte-identical", () => {
    const root = tmp("rks-cmd-file-");
    const prior = marked("rules v1");
    write(root, "CLAUDE.md", prior);
    const r = refreshClaudeMdManagedSection({ projectRoot: root, projectId: "calc", shellRoot: makeShell(), dryRun: true });
    expect(r.status).toBe("would_refresh");
    expect(r.written).toBe(false);
    expect(read(root, "CLAUDE.md")).toBe(prior);
  });
});

describe("upgradeProject — CLAUDE.md managed section", () => {
  it("a marked CLAUDE.md gets its managed section refreshed and a reconciled entry", () => {
    const root = makeChild(marked("rules v1"));
    const r = upgrade(root, makeShell());
    expect(r.ok).toBe(true);
    expect(read(root, "CLAUDE.md")).toBe(marked("rules v2 for calc"));
    expect(r.claudeMd.status).toBe("refreshed");
    expect(r.claudeMd.written).toBe(true);
    expect(claudeEntries(r)).toHaveLength(1);
  });

  it("backs up CLAUDE.md before writing it", () => {
    const prior = marked("rules v1");
    const root = makeChild(prior);
    const r = upgrade(root, makeShell());
    expect(r.backupPath).toBeTruthy();
    const dir = path.isAbsolute(r.backupPath) ? r.backupPath : path.join(root, r.backupPath);
    expect(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8")).toBe(prior);
  });

  it("an unmarked CLAUDE.md is left byte-identical with status unmarked and an adoption warning naming both markers", () => {
    const root = makeChild("MY CUSTOM CLAUDE\n");
    const r = upgrade(root, makeShell());
    expect(read(root, "CLAUDE.md")).toBe("MY CUSTOM CLAUDE\n");
    expect(r.claudeMd.status).toBe("unmarked");
    expect(r.claudeMd.written).toBe(false);
    expect(r.warnings.some((w) => w.includes("rks-managed:begin") && w.includes("rks-managed:end"))).toBe(true);
    expect(claudeEntries(r)).toEqual([]);
  });

  it("a malformed CLAUDE.md is left byte-identical with status malformed and a warning", () => {
    const bad = [CLAUDE_MD_MANAGED_END, "x", CLAUDE_MD_MANAGED_BEGIN, ""].join("\n");
    const root = makeChild(bad);
    const r = upgrade(root, makeShell());
    expect(read(root, "CLAUDE.md")).toBe(bad);
    expect(r.claudeMd.status).toBe("malformed");
    expect(r.claudeMd.written).toBe(false);
    expect(r.warnings.some((w) => w.includes("CLAUDE.md") && w.includes("malformed"))).toBe(true);
  });

  it("a child with no CLAUDE.md does not get one (status absent)", () => {
    const root = makeChild();
    const r = upgrade(root, makeShell());
    expect(fs.existsSync(path.join(root, "CLAUDE.md"))).toBe(false);
    expect(r.claudeMd.status).toBe("absent");
    expect(r.claudeMd.written).toBe(false);
  });

  it("a second upgrade with no template change leaves CLAUDE.md byte-identical (status unchanged, not written, no reconciled entry)", () => {
    const root = makeChild(marked("rules v1"));
    const shell = makeShell();
    upgrade(root, shell, deps("0.59.7"));
    const after1 = read(root, "CLAUDE.md");
    const r2 = upgrade(root, shell, deps("0.59.8"));
    expect(read(root, "CLAUDE.md")).toBe(after1);
    expect(r2.claudeMd.status).toBe("unchanged");
    expect(r2.claudeMd.written).toBe(false);
    expect(claudeEntries(r2)).toEqual([]);
  });

  it("--dry-run writes nothing to CLAUDE.md and lists the managed-section refresh in reconciled", () => {
    const prior = marked("rules v1");
    const root = makeChild(prior);
    const r = upgrade(root, makeShell(), deps(), { dryRun: true });
    expect(read(root, "CLAUDE.md")).toBe(prior);
    expect(r.reconciled.some((e) => e.includes("CLAUDE.md") && e.includes("rks-managed"))).toBe(true);
    expect(r.claudeMd.status).toBe("would_refresh");
    expect(r.claudeMd.written).toBe(false);
  });

  it("--dry-run on an unmarked CLAUDE.md lists no refresh preview and gives the adoption warning", () => {
    const root = makeChild("MY CUSTOM CLAUDE\n");
    const r = upgrade(root, makeShell(), deps(), { dryRun: true });
    expect(read(root, "CLAUDE.md")).toBe("MY CUSTOM CLAUDE\n");
    expect(r.claudeMd.status).toBe("unmarked");
    expect(r.reconciled.some((e) => e.includes("CLAUDE.md"))).toBe(false);
    expect(r.warnings.some((w) => w.includes("rks-managed:begin") && w.includes("rks-managed:end"))).toBe(true);
  });

  it("a marked CLAUDE.md with no shell template is left byte-identical with status template_missing and a warning", () => {
    const prior = marked("rules v1");
    const root = makeChild(prior);
    const r = upgrade(root, makeShell(null));
    expect(read(root, "CLAUDE.md")).toBe(prior);
    expect(r.claudeMd.status).toBe("template_missing");
    expect(r.claudeMd.written).toBe(false);
    expect(r.warnings).toContain(claudeMdManagedWarning("template_missing"));
  });

  it("a marked CLAUDE.md with an unmarked shell template is left byte-identical with status template_unmarked and a warning", () => {
    const prior = marked("rules v1");
    const root = makeChild(prior);
    const r = upgrade(root, makeShell("# CLAUDE.md\n\nno markers here\n"));
    expect(read(root, "CLAUDE.md")).toBe(prior);
    expect(r.claudeMd.status).toBe("template_unmarked");
    expect(r.claudeMd.written).toBe(false);
    expect(r.warnings).toContain(claudeMdManagedWarning("template_unmarked"));
  });

  it("report.preserved still contains CLAUDE.md", () => {
    const root = makeChild(marked("rules v1"));
    const r = upgrade(root, makeShell());
    expect(r.preserved).toContain("CLAUDE.md");
  });
});
