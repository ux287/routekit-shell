/**
 * backlog.feat.cursor-dispatcher-rules — the rks Dispatcher rules as an always-applied Cursor project
 * rule, .cursor/rules/rks-dispatcher.mdc. upgradeProject runs with stubbed reconcilers; the footprint
 * describe uses real git, and every subprocess spawn carries an explicit timeout.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_MD_MANAGED_BEGIN,
  CLAUDE_MD_MANAGED_END,
  RKS_DISPATCHER_RULES_REL,
  renderRksDispatcherRules,
} from "../../packages/cli/src/project/claude-md-managed.mjs";
import {
  RKS_CURSOR_RULES_REL,
  renderRksCursorRules,
  refreshRksCursorRules,
} from "../../packages/cli/src/project/cursor-rules.mjs";
import { upgradeProject } from "../../packages/cli/src/project/upgrade.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const TPL = ["# CLAUDE.md", "", CLAUDE_MD_MANAGED_BEGIN, "rules v2 for __PROJECT_ID__", CLAUDE_MD_MANAGED_END, ""].join("\n");

const created = [];
const tmp = (p) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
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
const cursorPath = (root) => path.join(root, ...RKS_CURSOR_RULES_REL.split("/"));
const readCursor = (root) => fs.readFileSync(cursorPath(root), "utf8");
const expected = (shellRoot, projectId) => renderRksCursorRules({ projectId, shellRoot }).content;

function makeShell(template = TPL) {
  const shell = tmp("rks-cur-shell-");
  write(shell, ".routekit/hooks-manifest.json", "{}\n");
  if (template !== null) write(shell, "templates/base/CLAUDE.md", template);
  return shell;
}
function makeChild() {
  const root = tmp("rks-cur-child-");
  write(root, ".rks/project.json", JSON.stringify({ id: "calc", rksVersion: "0.59.6" }, null, 2) + "\n");
  write(root, ".mcp.json", "{}\n");
  write(root, ".claude/settings.json", JSON.stringify({ hooks: {} }, null, 2) + "\n");
  return root;
}
const notARepoGit = () => () => {
  throw new Error("fatal: not a git repository");
};
function deps(to = "0.59.7", { realGit = false } = {}) {
  const d = {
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
  };
  if (!realGit) d.git = notARepoGit();
  return d;
}
const upgrade = (root, shell, opts, d = deps()) =>
  upgradeProject({ projectRoot: root, projectId: "calc", shellRoot: shell, opts }, d);

describe("renderRksCursorRules", () => {
  // AC1
  it("returns ok and an alwaysApply frontmatter block followed by exactly the Dispatcher rules render", () => {
    const r = renderRksCursorRules({ projectId: "demo", shellRoot: REPO_ROOT });
    const body = renderRksDispatcherRules({ projectId: "demo", shellRoot: REPO_ROOT });
    expect(r.status).toBe("ok");
    expect(body.status).toBe("ok");
    expect(r.content.startsWith("---\n")).toBe(true);
    const close = r.content.indexOf("\n---\n", 3);
    expect(close).toBeGreaterThan(0);
    const frontmatter = r.content.slice(4, close).split("\n");
    expect(frontmatter).toContain("alwaysApply: true");
    expect(frontmatter.some((l) => /^description: \S/.test(l))).toBe(true);
    expect(r.content.slice(close + 5).replace(/^\n/, "")).toBe(body.content);
    expect(r.content.split("\n").length).toBeLessThan(500);
  });

  // AC2
  it("returns template_missing or template_unmarked, and refreshRksCursorRules then writes nothing", () => {
    const shells = [makeShell(null), makeShell("# CLAUDE.md\n\nno markers here\n")];
    const renders = shells.map((shellRoot) => renderRksCursorRules({ projectId: "calc", shellRoot }));
    const refreshes = shells.flatMap((shellRoot) =>
      [false, true].map((dryRun) => {
        const root = tmp("rks-cur-child-");
        const r = refreshRksCursorRules({ projectRoot: root, projectId: "calc", shellRoot, dryRun });
        return { status: r.status, written: r.written, exists: fs.existsSync(cursorPath(root)) };
      }),
    );
    expect(renders.map((r) => r.status)).toEqual(["template_missing", "template_unmarked"]);
    expect(renders.map((r) => r.content)).toEqual([null, null]);
    expect(refreshes).toEqual([
      { status: "template_missing", written: false, exists: false },
      { status: "template_missing", written: false, exists: false },
      { status: "template_unmarked", written: false, exists: false },
      { status: "template_unmarked", written: false, exists: false },
    ]);
  });
});

describe("refreshRksCursorRules", () => {
  // AC3
  it("creates the rule file, reports unchanged on a second call, previews would_write in a dry run and overwrites a hand edit", () => {
    const shellRoot = makeShell();
    const root = tmp("rks-cur-child-");
    expect(fs.existsSync(path.join(root, ".cursor", "rules"))).toBe(false);
    const first = refreshRksCursorRules({ projectRoot: root, projectId: "calc", shellRoot });
    expect(first).toEqual({ status: "written", path: RKS_CURSOR_RULES_REL, written: true });
    expect(readCursor(root)).toBe(expected(shellRoot, "calc"));
    const second = refreshRksCursorRules({ projectRoot: root, projectId: "calc", shellRoot });
    expect(second).toEqual({ status: "unchanged", path: RKS_CURSOR_RULES_REL, written: false });
    write(root, RKS_CURSOR_RULES_REL, "hand edited\n");
    const dry = refreshRksCursorRules({ projectRoot: root, projectId: "calc", shellRoot, dryRun: true });
    expect(dry).toEqual({ status: "would_write", path: RKS_CURSOR_RULES_REL, written: false });
    expect(readCursor(root)).toBe("hand edited\n");
    const wet = refreshRksCursorRules({ projectRoot: root, projectId: "calc", shellRoot });
    expect(wet.status).toBe("written");
    expect(readCursor(root)).toBe(expected(shellRoot, "calc"));
  });
});

describe("upgradeProject — Cursor rule", () => {
  // AC5
  it("an ordinary child upgrade writes the Cursor rule and records written and a reconciled entry", () => {
    const shellRoot = makeShell();
    const root = makeChild();
    const r = upgrade(root, shellRoot);
    expect(r.ok).toBe(true);
    expect(r.rksCursorRules).toMatchObject({ status: "written", written: true, path: RKS_CURSOR_RULES_REL });
    expect(readCursor(root)).toBe(expected(shellRoot, "calc"));
    expect(r.reconciled).toContain(`${RKS_CURSOR_RULES_REL} (rks Dispatcher rules for Cursor written)`);
  });

  it("a dry run records would_write and writes no Cursor rule", () => {
    const root = makeChild();
    const r = upgrade(root, makeShell(), { dryRun: true });
    expect(r.rksCursorRules.status).toBe("would_write");
    expect(r.reconciled).toContain(`write ${RKS_CURSOR_RULES_REL} (rks Dispatcher rules for Cursor)`);
    expect(fs.existsSync(cursorPath(root))).toBe(false);
  });

  it("an rks shell checkout upgrade writes no Cursor rule, wet or dry run", () => {
    const results = [false, true].map((dryRun) => {
      const root = makeChild();
      write(root, "packages/mcp-rks/package.json", JSON.stringify({ name: "@routekit/mcp-rks", version: "1.0.0" }) + "\n");
      const r = upgrade(root, makeShell(), { dryRun });
      return { rules: r.rksDispatcherRules.status, cursor: r.rksCursorRules ?? null, exists: fs.existsSync(cursorPath(root)) };
    });
    expect(results).toEqual([
      { rules: "not_applicable", cursor: null, exists: false },
      { rules: "not_applicable", cursor: null, exists: false },
    ]);
  });

  // AC6
  it("the .claude/rules/rks-dispatcher.md content and report.rksDispatcherRules are unchanged", () => {
    const shellRoot = makeShell();
    const root = makeChild();
    const r = upgrade(root, shellRoot);
    expect(r.rksDispatcherRules).toEqual({ status: "written", path: RKS_DISPATCHER_RULES_REL, written: true });
    const rulesText = fs.readFileSync(path.join(root, ...RKS_DISPATCHER_RULES_REL.split("/")), "utf8");
    expect(rulesText).toBe(renderRksDispatcherRules({ projectId: "calc", shellRoot }).content);
    expect(r.reconciled).toContain(`${RKS_DISPATCHER_RULES_REL} (rks Dispatcher rules written)`);
  });
});

describe("upgradeProject — Cursor rule footprint commit (real git)", () => {
  const ENV_KEYS = ["HOME", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
  let savedEnv;
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      HOME: tmp("rks-cur-home-"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    });
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const git = (cwd, args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
  };
  const porcelain = (cwd) => git(cwd, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean);

  it("the Cursor rule is committed with the upgrade footprint and the tree is left clean", () => {
    const root = makeChild();
    write(root, "src/app.js", "export const a = 1;\n");
    write(root, ".gitignore", "node_modules/\n");
    git(root, ["init", "-q", "-b", "feature/work"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "fixture"]);
    const r = upgrade(root, makeShell(), undefined, deps("0.59.7", { realGit: true }));
    expect(r.ok).toBe(true);
    expect(r.rksCursorRules.status).toBe("written");
    expect(r.committed).toBe(true);
    expect(r.committedFiles).toContain(RKS_CURSOR_RULES_REL);
    expect(porcelain(root)).toEqual([]);
  });
});
