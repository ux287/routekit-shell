/**
 * redirect-bash-to-governor — read-only CI allowlist (Part B of the /ci skill).
 *
 * Under guardrails-on, the bash-redirect hook normally routes ALL Bash to the
 * Governor. This pins the narrow read-only CI observability carve-out that lets
 * the /ci skill run: read-only `gh run list|view|download` and
 * `node scripts/analyze-vitest-report.mjs` are ALLOWED; everything else —
 * including MUTATING gh and any shell-chaining/redirection bypass — still
 * REDIRECTS.
 *
 * The hook is spawned by its canonical path (packages/hooks/...), which is the
 * source of truth and is always present in-repo regardless of guardrails state.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isOffRailSession, committedDeployedHook } from "../helpers/off-rail-deployed-hooks.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOOK = path.join(PROJECT_ROOT, "packages/hooks/write/redirect-bash-to-governor.mjs");

let tmpProjectDir;
let cleanRepo;
let repoCount = 0;
beforeAll(() => {
  // Isolate telemetry writes and git config: every hook spawn runs against a temp git repo.
  tmpProjectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-ci-allowlist-")));
  cleanRepo = makeGitRepo("clean");
});
afterAll(() => {
  try { fs.rmSync(tmpProjectDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

/**
 * Hermetic env for a hook or git child process — backlog.fix.shell-bash-git-read-verb-external-program-exec:
 * built from process.env with every GIT_ variable, PAGER and any inherited CLAUDE_PROJECT_DIR removed,
 * HOME and XDG_CONFIG_HOME in the temp dir and GIT_CONFIG_NOSYSTEM=1. GIT_CONFIG_GLOBAL is never used
 * for isolation here: it is itself a redirect trigger.
 */
function hermeticEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k === "PAGER" || k === "CLAUDE_PROJECT_DIR") continue;
    env[k] = v;
  }
  const home = path.join(tmpProjectDir, "home");
  fs.mkdirSync(home, { recursive: true });
  env.HOME = home;
  env.XDG_CONFIG_HOME = path.join(home, ".config");
  env.GIT_CONFIG_NOSYSTEM = "1";
  return Object.assign(env, extra);
}

function realGitIn(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, env: hermeticEnv(), encoding: "utf8", timeout: 10_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r;
}

function makeGitRepo(name = `repo-${++repoCount}`) {
  const dir = path.join(tmpProjectDir, name);
  fs.mkdirSync(dir, { recursive: true });
  realGitIn(dir, ["init", "-q"]);
  return dir;
}

function setGitConfig(repo, key, value) {
  realGitIn(repo, ["config", key, value]);
}

/**
 * Spawn the hook. By default the spawn cwd, CLAUDE_PROJECT_DIR and the payload cwd all name the
 * clean temp repo; per-call overrides set them apart (cwd, projectDir, spawnCwd), omit the payload
 * cwd (omitCwd), delete CLAUDE_PROJECT_DIR (unsetProjectDir) or add env entries (env).
 */
function runBashHook(command, {
  hook = HOOK, toolName = "Bash", guardrails = "on", repo, cwd, projectDir, spawnCwd,
  omitCwd = false, unsetProjectDir = false, env = {}, timeout = 10_000,
} = {}) {
  const base = repo ?? cleanRepo;
  const hookEnv = hermeticEnv({
    CLAUDE_PROJECT_DIR: projectDir ?? base,
    RKS_GUARDRAILS: guardrails,
    RKS_PROJECT_ID: "test-project",
    ...env,
  });
  if (unsetProjectDir) delete hookEnv.CLAUDE_PROJECT_DIR;
  const hookPayload = { tool_name: toolName, tool_input: { command } };
  if (!omitCwd) hookPayload.cwd = cwd ?? base;
  const result = spawnSync("node", [hook], {
    input: JSON.stringify(hookPayload),
    encoding: "utf8",
    cwd: spawnCwd ?? base,
    env: hookEnv,
    timeout: timeout,
  });
  return { exitCode: result.status, stdout: result.stdout || "", stderr: result.stderr || "", error: result.error };
}

function expectAllowed(command, opts) {
  const r = runBashHook(command, opts);
  expect(r.exitCode, `expected ALLOW (exit 0) for: ${JSON.stringify(command)} | stdout=${r.stdout}`).toBe(0);
  expect(r.stdout.trim(), `expected empty stdout (allow) for: ${JSON.stringify(command)}`).toBe("");
}

function expectRedirected(command, opts) {
  const r = runBashHook(command, opts);
  expect(r.exitCode).toBe(0);
  expect(r.stdout, `expected REDIRECT (Pattern A) for: ${JSON.stringify(command)}`).not.toBe("");
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  expect(out.permissionDecision).toBe("deny");
  expect(out.additionalContext).toContain("REDIRECT ORDER:");
  expect(out.additionalContext).toContain("GOVERNOR ROUTING:");
}

describe("redirect-bash-to-governor — read-only CI allowlist", () => {
  describe("ALLOW: read-only CI inspection commands the /ci skill uses", () => {
    const allowed = [
      'gh run list --branch staging --limit 5 --json databaseId,conclusion,workflowName',
      'gh run view 123 --json conclusion,jobs,workflowName,startedAt,updatedAt',
      'gh run view 123 --log-failed',
      'gh run download 123 --pattern "vitest-unit-*" --dir /tmp/ci-123-artifacts',
      'node scripts/analyze-vitest-report.mjs /tmp/ci-123-artifacts/shard.json',
      '\n\tgh run list --limit 5', // leading whitespace-only is trimmed, still allowed
    ];
    for (const cmd of allowed) {
      it(`allows: ${JSON.stringify(cmd)}`, () => expectAllowed(cmd));
    }
  });

  describe("REDIRECT: mutating gh and non-allowlisted commands", () => {
    const redirected = [
      'gh pr merge 5',
      'gh pr comment 5 --body "see gh run 5"', // embedded "gh run" substring must NOT leak through
      'gh pr edit 5',
      'gh run rerun 123',
      'gh run cancel 123',
      'gh run delete 123',  // only list/view/download and watch <run-id> are allowed
      'gh run watch',               // bare watch opens the interactive picker: redirected
      'gh run watch --exit-status 123', // id must come immediately after the verb
      'gh run watch abc',           // non-numeric id
      'gh workflow run ci.yml',
      'gh workflow dispatch ci.yml',
      'rm -rf /tmp/foo',
      'npx vitest run',
      'git commit -m wip',
    ];
    for (const cmd of redirected) {
      it(`redirects: ${JSON.stringify(cmd)}`, () => expectRedirected(cmd));
    }
  });

  describe("REDIRECT: shell-chaining / redirection / injection bypass attempts", () => {
    const bypass = [
      'echo x && gh run list',
      'gh run list; rm -rf /tmp/foo',
      'gh run list && gh pr merge 5',
      'gh run list | sh',
      'gh run view 123 --log-failed > /tmp/x.log', // output redirection
      'gh run list `rm -rf /tmp/x`',               // backtick substitution
      'gh run list $(rm -rf /tmp/x)',              // $() substitution
      'gh run list\nrm -rf /tmp/x',                // embedded newline
    ];
    for (const cmd of bypass) {
      it(`redirects bypass: ${JSON.stringify(cmd)}`, () => expectRedirected(cmd));
    }
  });

  describe("ALLOW: read-only git inspection (backlog.fix.ci-readonly-git-allowlist)", () => {
    const allowed = [
      'git branch',              // bare = list all branches (read-only)
      'git branch --list',
      'git branch --show-current',
    ];
    for (const cmd of allowed) {
      it(`allows: ${JSON.stringify(cmd)}`, () => expectAllowed(cmd));
    }
  });

  describe("REDIRECT: git mutations, branch creation, and mutation-leak via trailing flags", () => {
    const redirected = [
      'git branch my-new-branch',   // branch CREATION is not read-only
      'git push origin staging',
      'git checkout main',
      'git merge feature',
      'git reset --hard HEAD',
      'git rebase main',
      // Mutation-leak cases: a leading read-only flag must NOT smuggle a trailing mutating
      // flag. The terminal-anchored `git branch` regex rejects all of these.
      'git branch -v -d foo',
      'git branch --list -D foo',
      'git branch -a -m old new',
      'git branch -r -d origin/foo',
    ];
    for (const cmd of redirected) {
      it(`redirects: ${JSON.stringify(cmd)}`, () => expectRedirected(cmd));
    }
  });

  it("non-Bash tools are never intercepted by this hook", () => {
    const r = runBashHook("gh pr merge 5", { toolName: "Read" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  describe("ALLOW: metacharacters inside balanced quotes (backlog.fix.bash-metachar-check-quote-aware AC9)", () => {
    const allowed = [
      'gh run list --workflow "CI (unit)"',
      "gh run view 123 --jq '.jobs[] | .name'",
      `gh run view 123 --jq '.jobs[] | select(.conclusion=="failure")'`,
    ];
    for (const cmd of allowed) {
      it(`allows: ${JSON.stringify(cmd)}`, () => expectAllowed(cmd));
    }
  });

  describe("REDIRECT: quoted verb, ambiguous quoting, 2>&1 and unquoted control (backlog.fix.bash-metachar-check-quote-aware AC7-AC9)", () => {
    const redirected = [
      'gh "run" list',
      'git "branch"',
      'gh run view "$(rm x)"',
      'gh run view "`rm x`"',
      'gh run view "$HOME"',
      'gh run view "x',
      "gh run view 'x",
      "gh run view 'a\nb'",
      'gh run list 2>&1',
      'gh run list | head',
      'gh run list && git push',
      'gh run list; rm x',
      'gh run list $(rm x)',
      'gh run list `rm x`',
      'gh run list > f',
      'gh run list\nrm x',
    ];
    for (const cmd of redirected) {
      it(`redirects: ${JSON.stringify(cmd)}`, () => expectRedirected(cmd));
    }
  });

  describe("gh run watch <numeric-run-id> (backlog.feat.shell-bash-allow-gh-run-watch)", () => {
    it("allows the observed CI-after-push watch command", () => {
      expectAllowed("gh run watch 42758843501 --exit-status --interval 30");
    });

    it("allows watch with a numeric id first, with or without trailing flags", () => {
      for (const cmd of ["gh run watch 123", "gh run watch 123 --compact"]) expectAllowed(cmd);
    });

    it("redirects bare watch, flags before the id, and a non-numeric id", () => {
      for (const cmd of ["gh run watch", "gh run watch --exit-status 123", "gh run watch abc"]) expectRedirected(cmd);
    });

    it("redirects metacharacter bypasses on watch", () => {
      for (const cmd of [
        "gh run watch 123 && gh pr merge 5",
        "gh run watch 123; rm -rf /tmp/x",
        "gh run watch 123 | tail",
        "gh run watch 123 2>&1",
        "gh run watch 123 $(rm x)",
      ]) expectRedirected(cmd);
    });

    it("mutating gh stays redirected", () => {
      for (const cmd of [
        "gh run rerun 123",
        "gh run cancel 123",
        "gh run delete 123",
        "gh workflow run ci.yml",
        "gh pr merge 5",
      ]) expectRedirected(cmd);
    });

    it("redirect instructions name gh run watch <numeric-run-id>", () => {
      const r = runBashHook("npm run build");
      const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
      expect(ctx).toContain("gh run watch <numeric-run-id>");
    });

    it("CLAUDE.md Bash section lists gh run watch <numeric-run-id> with the id-first rule", () => {
      const md = fs.readFileSync(path.join(PROJECT_ROOT, "CLAUDE.md"), "utf8");
      const start = md.indexOf("### Bash is the exception");
      expect(start).toBeGreaterThan(-1);
      const eol = md.indexOf("\n", start);
      const next = md.slice(eol).search(/^#{2,3} /m);
      const section = md.slice(start, next === -1 ? undefined : eol + next);
      expect(section).toContain("`gh run watch <numeric-run-id>`");
      expect(section).toMatch(/immediately after `watch`/);
    });
  });

  describe("content-read git verbs and git branch -v are not admitted (backlog.fix.shell-bash-drop-git-content-read-verbs)", () => {
    const CANONICAL_REL = "packages/hooks/write/redirect-bash-to-governor.mjs";
    const DEPLOYED_REL = ".routekit/hooks/write/redirect-bash-to-governor.mjs";
    const RELOCATED_REL = ".routekit/hooks.bak/write/redirect-bash-to-governor.mjs";
    const TEMPLATE_REL = "templates/generic/.routekit/hooks/write/redirect-bash-to-governor.mjs";
    const norm = (s) => s.replace(/\s+/g, " ");

    /** A CLAUDE.md section from its heading to the next heading of level 2 or 3. */
    function claudeSection(heading) {
      const md = fs.readFileSync(path.join(PROJECT_ROOT, "CLAUDE.md"), "utf8");
      const start = md.indexOf(heading);
      expect(start, `CLAUDE.md heading ${heading}`).toBeGreaterThan(-1);
      const eol = md.indexOf("\n", start);
      const next = md.slice(eol).search(/^#{2,3} /m);
      return md.slice(start, next === -1 ? undefined : eol + next);
    }

    it("redirects git status, log, show and diff in every form", () => {
      expectRedirected("git status");
      expectRedirected("git status --porcelain");
      expectRedirected("git log");
      expectRedirected("git log --oneline -5");
      expectRedirected('git log --format="%h (%s)"');
      expectRedirected("git log -p");
      expectRedirected("git show HEAD");
      expectRedirected("git show HEAD:CLAUDE.md");
      expectRedirected("git diff");
      expectRedirected("git diff --stat");
      expectRedirected("git diff HEAD~1 -- CLAUDE.md");
    });

    it("redirects every git branch form carrying -v", () => {
      expectRedirected("git branch -v");
      expectRedirected("git branch -v -v");
      expectRedirected("git branch --list -v");
      expectRedirected("git branch -a -v");
      expectRedirected("git branch -r -v");
    });

    it("redirects git rev-parse forms outside the no-history set", () => {
      expectRedirected("git rev-parse HEAD");
      expectRedirected("git rev-parse --short HEAD");
      expectRedirected("git rev-parse --verify HEAD");
      expectRedirected("git rev-parse HEAD~1");
      expectRedirected("git rev-parse --show-toplevel HEAD");
      expectRedirected("git rev-parse");
    });

    it("still admits no-history git rev-parse, name-listing git branch forms, gh run and the vitest report script", () => {
      expectAllowed("git rev-parse --abbrev-ref HEAD");
      expectAllowed("git rev-parse --show-toplevel");
      expectAllowed("git rev-parse --is-inside-work-tree");
      expectAllowed("git rev-parse --git-dir");
      expectAllowed("git rev-parse --show-toplevel --is-inside-work-tree");
      expectAllowed("git branch");
      expectAllowed("git branch --list");
      expectAllowed("git branch --show-current");
      expectAllowed("git branch -a");
      expectAllowed("git branch -r");
      expectAllowed("git branch -l");
      expectAllowed("git branch -a -r");
      expectAllowed("gh run list");
      expectAllowed("gh run view 123");
      expectAllowed("gh run download 123");
      expectAllowed("gh run watch 123");
      expectAllowed("node scripts/analyze-vitest-report.mjs");
    });

    it("hook source keeps only the anchored rev-parse forms and the git branch flag group without -v", () => {
      const src = fs.readFileSync(path.join(PROJECT_ROOT, CANONICAL_REL), "utf8");
      expect(src).toContain(String.raw`/^git\s+branch(\s+(--list|--show-current|-a|-r|-l))*\s*$/`);
      expect(src).toContain(String.raw`/^git\s+rev-parse\s+--abbrev-ref\s+HEAD\s*$/`);
      expect(src).toContain(
        String.raw`/^git\s+rev-parse(\s+(--show-toplevel|--git-dir|--absolute-git-dir|--git-common-dir|--show-prefix|--show-cdup|--is-inside-work-tree|--is-inside-git-dir|--is-bare-repository|--is-shallow-repository))+\s*$/`,
      );
      expect(src).not.toContain("(--list|--show-current|-a|-r|-v|-l)");
      expect(src).not.toContain("(status|log|rev-parse|show|diff)");
      expect(src).not.toContain(String.raw`/^git\s+rev-parse(\s|$)/`);
    });

    it("admits balanced-quote metacharacters on gh run", () => {
      expectAllowed('gh run list --workflow "CI (unit)"');
      expectAllowed("gh run view 123 --jq '.jobs[] | .name'");
      expectAllowed(`gh run view 123 --jq '.jobs[] | select(.conclusion=="failure")'`);
    });

    it("redirects quoted verb, ambiguous quoting and unquoted control on gh run", () => {
      expectRedirected('gh "run" list');
      expectRedirected('git "branch"');
      expectRedirected('gh run view "$(rm x)"');
      expectRedirected('gh run view "`rm x`"');
      expectRedirected('gh run view "$HOME"');
      expectRedirected('gh run view "x');
      expectRedirected("gh run view 'x");
      expectRedirected("gh run view 'a\nb'");
      expectRedirected("gh run list | head");
      expectRedirected("gh run list && gh pr merge 5");
      expectRedirected("gh run list; rm x");
      expectRedirected("gh run list $(rm x)");
      expectRedirected("gh run list `rm x`");
      expectRedirected("gh run list > f");
      expectRedirected("gh run list 2>&1");
      expectRedirected("gh run list\nrm x");
    });

    it("redirect instructions route reads to the Research Governor and name git branch --show-current and rks_git_state", () => {
      const r = runBashHook("npm run build");
      expect(r.stdout).not.toBe("");
      const ctx = norm(JSON.parse(r.stdout).hookSpecificOutput.additionalContext);
      expect(ctx).not.toContain("status|log|rev-parse|show|diff");
      expect(ctx).not.toContain("read-only forms of git branch");
      expect(ctx).toContain("git rev-parse --abbrev-ref HEAD");
      expect(ctx).toMatch(/file contents, history and commit hashes go through the Research Governor/);
      expect(ctx).toContain("git branch --show-current");
      expect(ctx).toContain("rks_git_state");
    });

    it("CLAUDE.md Bash section drops the content-read verbs and -v and names the governed route", () => {
      const section = norm(claudeSection("### Bash is the exception"));
      expect(section).not.toMatch(/`git status`, `git log`, `git rev-parse`, `git show`, `git diff` — matched only/);
      expect(section).not.toContain("`--list`/`--show-current`/`-a`/`-r`/`-v`/`-l`");
      expect(section).toContain("`--list`/`--show-current`/`-a`/`-r`/`-l`");
      expect(section).toContain("git rev-parse --abbrev-ref HEAD");
      expect(section).toContain("`git rev-parse HEAD` and `git rev-parse --short HEAD` print commit hashes and redirect");
      expect(section).not.toContain("git log --format");
      expect(section).not.toContain("git log --grep");
      expect(section).not.toContain("git log -5");
      expect(section).not.toContain("The hook permitting it is a gap, not a grant.");
      expect(section).not.toContain("branch, status, history, diffs");
      expect(section).toContain("This allowlist does not override the Dispatcher Read Boundary Rule.");
      expect(section).toContain("branch names and repository paths");
      expect(section).toContain("Research Governor");
      expect(section).toContain("git branch --show-current");
      expect(section).toContain("rks_git_state");
      expect(section).toContain("`git -C <path> status` does NOT match");
    });

    it("CLAUDE.md Observations section no longer calls git log or git status output allowlisted", () => {
      const section = norm(claudeSection("## Observations, Not Conclusions"));
      expect(section).not.toContain("Allowlisted `git log` / `git status`");
      expect(section).toContain("VERBATIM AS OUTPUT");
    });

    it("template hook copy is byte-identical to canonical", () => {
      const canonical = fs.readFileSync(path.join(PROJECT_ROOT, CANONICAL_REL));
      const template = fs.readFileSync(path.join(PROJECT_ROOT, TEMPLATE_REL));
      expect(template.equals(canonical)).toBe(true);
    });

    it("RKS_GUARDRAILS=off still redirects content-read git verbs, git rev-parse HEAD, git branch -v and gh pr merge", () => {
      for (const cmd of ["git show HEAD:CLAUDE.md", "git log -p", "git branch -v", "git rev-parse HEAD", "gh pr merge 5"]) {
        expectRedirected(cmd, { guardrails: "off" });
      }
    });

    it("deployed hook copy is byte-identical to canonical once hooks are restored", () => {
      // Session markers decide, not CI (isOffRailSession; backlog.fix.offrail-deployed-hook-witnesses-session-state).
      const relocated = fs.existsSync(path.join(PROJECT_ROOT, ".routekit/hooks.bak/write"))
        && isOffRailSession(PROJECT_ROOT);
      if (relocated) {
        // Off-rail session in progress: the write tier is relocated to hooks.bak, and the relocated copy
        // is exactly HEAD's committed deployed copy.
        expect(fs.existsSync(path.join(PROJECT_ROOT, DEPLOYED_REL))).toBe(false);
        expect(fs.readFileSync(path.join(PROJECT_ROOT, RELOCATED_REL)).equals(committedDeployedHook(PROJECT_ROOT, "write/redirect-bash-to-governor.mjs"))).toBe(true);
        return;
      }
      const canonical = fs.readFileSync(path.join(PROJECT_ROOT, CANONICAL_REL));
      const deployed = fs.readFileSync(path.join(PROJECT_ROOT, DEPLOYED_REL));
      expect(deployed.equals(canonical)).toBe(true);
    });
  });

  describe("git read verbs --output (backlog.fix.shell-bash-git-read-verb-output-file-write)", () => {
    let gitHome;
    let gitRepo;
    let gitEnv;
    const realGit = (args) => spawnSync(
      "git",
      ["-c", "user.name=rks-test", "-c", "user.email=rks-test@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: gitRepo, env: gitEnv, encoding: "utf8", timeout: 10_000 },
    );

    beforeAll(() => {
      gitHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-git-output-"));
      gitRepo = path.join(gitHome, "repo");
      fs.mkdirSync(gitRepo);
      const globalConfig = path.join(gitHome, "gitconfig");
      fs.writeFileSync(globalConfig, "");
      gitEnv = {
        PATH: process.env.PATH,
        HOME: gitHome,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      };
      const init = realGit(["init", "-q"]);
      if (init.status !== 0) throw new Error("git init failed: " + (init.stderr || String(init.error)));
      const commit = realGit(["commit", "--allow-empty", "-q", "-m", "init"]);
      if (commit.status !== 0) throw new Error("git commit failed: " + (commit.stderr || String(commit.error)));
    });
    afterAll(() => {
      try { fs.rmSync(gitHome, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    it("redirects --output on git log, show and diff in the = and space-separated forms", () => {
      expectRedirected("git log --output=/tmp/x");
      expectRedirected("git log -p --output /tmp/x");
      expectRedirected("git show --output=/tmp/x HEAD");
      expectRedirected("git diff --output=notes/x.md");
    });

    it("redirects quoted, split-quote and --out abbreviated forms", () => {
      expectRedirected('git diff "--output=x"');
      expectRedirected("git log --o''utput=x");
      expectRedirected("git diff --out=x");
      expectRedirected('git rev-parse "--output=x"');
      expectRedirected("git rev-parse --o''utput=x");
      expectRedirected("git rev-parse --out=x");
    });

    it("redirects --output on git status and git rev-parse", () => {
      expectRedirected("git status --output=x");
      expectRedirected("git rev-parse --output=x");
      expectRedirected("git rev-parse --output /tmp/x HEAD");
      expectRedirected("git rev-parse HEAD --output=notes/x.md");
      expectRedirected("git branch --output=x");
    });

    it("still allows read-only git, gh run view and analyze-vitest-report without --output", () => {
      expectAllowed("git rev-parse --show-toplevel");
      expectAllowed("git rev-parse --abbrev-ref HEAD");
      expectAllowed("git branch --list");
      expectAllowed("git branch --show-current");
      expectAllowed("gh run view 123 --log");
      expectAllowed("node scripts/analyze-vitest-report.mjs /tmp/ci-123-artifacts/shard.json");
    });

    it("redirect instructions name the --output exclusion", () => {
      const r = runBashHook("npm run build");
      const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
      expect(ctx).toContain("--output");
    });

    it("CLAUDE.md Bash section names the --output exclusion", () => {
      const md = fs.readFileSync(path.join(PROJECT_ROOT, "CLAUDE.md"), "utf8");
      const start = md.indexOf("### Bash is the exception");
      expect(start).toBeGreaterThan(-1);
      const eol = md.indexOf("\n", start);
      const next = md.slice(eol).search(/^#{2,3} /m);
      const section = md.slice(start, next === -1 ? undefined : eol + next);
      expect(section).toContain("--output");
      const normalized = section.replace(/`/g, "").replace(/\s+/g, " ");
      expect(normalized).toContain("any word that starts with --out");
    });

    // backlog.fix.git-out-refusal-isolated-test: isolate the --out guard. On the canonical hook the
    // terminal-anchored git branch regex already refuses `git branch --output=x`, so those cases never
    // reach the guard. Temp-dir mutants widen that regex; only the guard then stands between the
    // command and an ALLOW. Both mutants run through runBashHook's hermetic isolation.
    const HOOK_OUTPUT_IMPORT = '"../system/hook-output.mjs"';
    const SHELL_WORDS_IMPORT = '"../lib/shell-words.mjs"';
    const BRANCH_REGEX = "/^git\\s+branch(\\s+(--list|--show-current|-a|-r|-l))*\\s*$/.test(cmd)";
    const WIDENED_BRANCH_REGEX = "/^git\\s+branch(\\s|$)/.test(cmd)";
    const OUT_GUARD_LINE =
      "  if (/^git(\\s|$)/.test(cmd) && cmd.replace(/['\"]/g, \"\").split(/\\s+/).some((w) => w.startsWith(\"--out\"))) return false;\n";
    const mutantDirs = [];

    function writeGuardMutant(name, { keepGuard }) {
      const src = fs.readFileSync(HOOK, "utf8");
      for (const s of [HOOK_OUTPUT_IMPORT, SHELL_WORDS_IMPORT, BRANCH_REGEX, OUT_GUARD_LINE]) {
        expect(src, `canonical hook must contain ${s}`).toContain(s);
      }
      // Any other relative import would not resolve from the temp dir; fail with a clear message instead.
      const relativeImports = [...src.matchAll(/(?:from\s+|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((m) => `"${m[1]}"`);
      expect(relativeImports.sort()).toEqual([HOOK_OUTPUT_IMPORT, SHELL_WORDS_IMPORT].sort());
      const hooksRoot = path.join(PROJECT_ROOT, "packages", "hooks");
      let mutant = src
        .replace(HOOK_OUTPUT_IMPORT, JSON.stringify(pathToFileURL(path.join(hooksRoot, "system", "hook-output.mjs")).href))
        .replace(SHELL_WORDS_IMPORT, JSON.stringify(pathToFileURL(path.join(hooksRoot, "lib", "shell-words.mjs")).href))
        .replace(BRANCH_REGEX, WIDENED_BRANCH_REGEX);
      if (!keepGuard) mutant = mutant.replace(OUT_GUARD_LINE, "");
      expect(mutant).not.toBe(src);
      expect(mutant.includes(OUT_GUARD_LINE)).toBe(keepGuard);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-out-guard-mutant-"));
      mutantDirs.push(dir);
      const realDir = fs.realpathSync(dir);
      expect(realDir.startsWith(fs.realpathSync(os.tmpdir()) + path.sep)).toBe(true);
      expect(realDir.startsWith(PROJECT_ROOT + path.sep)).toBe(false);
      const file = path.join(dir, name);
      fs.writeFileSync(file, mutant);
      return file;
    }

    afterAll(() => {
      for (const d of mutantDirs) fs.rmSync(d, { recursive: true, force: true });
    });

    it("canonical hook holds every substring the guard mutation replaces", () => {
      const src = fs.readFileSync(HOOK, "utf8");
      expect(src).toContain(HOOK_OUTPUT_IMPORT);
      expect(src).toContain(SHELL_WORDS_IMPORT);
      expect(src).toContain(BRANCH_REGEX);
      expect(src).toContain(OUT_GUARD_LINE);
    });

    it("guarded mutant with a widened git branch regex still redirects --output, quoted --output and --out", () => {
      const hook = writeGuardMutant("guarded.mjs", { keepGuard: true });
      expectAllowed("git branch --list", { hook });
      expectRedirected("git branch --output=x", { hook });
      expectRedirected('git branch "--output=x"', { hook });
      expectRedirected("git branch --out=x", { hook });
    });

    it("unguarded control mutant with a widened git branch regex allows git branch --output=x", () => {
      const hook = writeGuardMutant("unguarded.mjs", { keepGuard: false });
      expectAllowed("git branch --output=x", { hook });
    });

    it("guard mutants are written only under os.tmpdir() and removed afterward", () => {
      const tmpRoot = fs.realpathSync(os.tmpdir());
      const file = writeGuardMutant("placement.mjs", { keepGuard: true });
      const real = fs.realpathSync(file);
      expect(real.startsWith(tmpRoot + path.sep)).toBe(true);
      expect(real.startsWith(PROJECT_ROOT + path.sep)).toBe(false);
      const dir = mutantDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("hook source no longer claims the verbs are read-only regardless of trailing args", () => {
      const src = fs.readFileSync(HOOK, "utf8");
      expect(src).not.toContain("read-only regardless of trailing args");
    });

    it("real git log --output writes a file in a temp repo", () => {
      const out = path.join(gitHome, "out.txt");
      const r = realGit(["log", "-1", "--output=" + out]);
      expect(r.error).toBeUndefined();
      expect(r.status, r.stderr).toBe(0);
      expect(fs.existsSync(out)).toBe(true);
    });

    it("real git does not honor --ou or --o as --output", () => {
      const ou = path.join(gitHome, "ou.txt");
      const o = path.join(gitHome, "o.txt");
      const rOu = realGit(["log", "-1", "--ou=" + ou]);
      const rO = realGit(["log", "-1", "--o=" + o]);
      expect(rOu.error).toBeUndefined();
      expect(rO.error).toBeUndefined();
      expect(fs.existsSync(ou)).toBe(false);
      expect(fs.existsSync(o)).toBe(false);
    });

    it("the canonical and template hook copies are byte-identical", () => {
      const canonical = fs.readFileSync(HOOK);
      const template = fs.readFileSync(path.join(PROJECT_ROOT, "templates", "generic", ".routekit", "hooks", "write", "redirect-bash-to-governor.mjs"));
      expect(template.equals(canonical)).toBe(true);
    });

    it("the deployed hook copy is byte-identical to canonical once hooks are restored", () => {
      const rel = path.join("write", "redirect-bash-to-governor.mjs");
      const canonical = fs.readFileSync(HOOK);
      const live = path.join(PROJECT_ROOT, ".routekit", "hooks", rel);
      // Relocation branch ONLY inside a live off-rail session. Both must hold: (a) the write tier is
      // relocated to .routekit/hooks.bak/write, and (b) isOffRailSession (.routekit/hooks.bak and
      // .rks/active-scope.json, SCOPE_FILE in packages/mcp-rks/src/server/guardrails-audit.mjs, written by
      // rks_guardrails_off, deleted by rks_guardrails_on and rks_guardrails_abort). CI is not consulted:
      // both markers are gitignored, so a CI checkout never has them. An orphaned hooks.bak with no scope
      // file (interrupted or failed restore) falls through to the Buffer equality below, which fails
      // (ENOENT or inequality) when the live copy is missing or differs.
      // @see backlog.fix.offrail-deployed-hook-witnesses-session-state
      const relocated = fs.existsSync(path.join(PROJECT_ROOT, ".routekit", "hooks.bak", "write"));
      if (relocated && isOffRailSession(PROJECT_ROOT)) {
        // Off-rail: sync-hooks skips the project copy (scripts/sync-hooks.mjs). Not a silent skip:
        // assert the relocation and that the relocated copy is exactly HEAD's committed deployed copy;
        // equality with canonical is asserted after rks_guardrails_on and in CI.
        expect(fs.existsSync(live), "live write-tier copy must be absent while off-rail").toBe(false);
        expect(fs.readFileSync(path.join(PROJECT_ROOT, ".routekit", "hooks.bak", rel)).equals(committedDeployedHook(PROJECT_ROOT, rel)), "relocated copy").toBe(true);
        return;
      }
      expect(fs.readFileSync(live).equals(canonical)).toBe(true);
    });
  });

  describe("git program-running options, config and environment (backlog.fix.shell-bash-git-read-verb-external-program-exec)", () => {
    const ADMITTED_GIT = [
      "git rev-parse --show-toplevel",
      "git rev-parse --abbrev-ref HEAD",
      "git branch",
      "git branch --show-current",
    ];
    const PROGRAM_CONFIG = [
      ["diff.external", "x"],
      ["diff.x.command", "x"],
      ["diff.x.textconv", "x"],
      ["filter.x.clean", "x"],
      ["filter.x.process", "x"],
      ["filter.x.smudge", "x"],
      ["core.fsmonitor", "true"],
      ["core.pager", "cat"],
      ["pager.log", "cat"],
      ["pager.branch", "cat"],
      ["log.showSignature", "true"],
      ["gpg.program", "x"],
      ["gpg.ssh.program", "x"],
      ["submodule.s.url", "x"],
    ];
    const PROGRAM_ENV = [
      "GIT_EXTERNAL_DIFF", "GIT_PAGER", "PAGER",
      "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
    ];

    function repoWithConfig(key, value) {
      const repo = makeGitRepo();
      setGitConfig(repo, key, value);
      return repo;
    }

    function malformedRepo() {
      const repo = makeGitRepo();
      fs.appendFileSync(path.join(repo, ".git", "config"), "\n[core\nthis is not config\n");
      return repo;
    }

    /** A repo with diff driver x (textconv and command scripts that touch a marker), a .gitattributes entry and history. */
    function driverRepo(marker) {
      const repo = makeGitRepo();
      const script = path.join(repo, "..", `${path.basename(repo)}-driver.sh`);
      fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nif [ "$#" -eq 1 ]; then cat "$1"; fi\nexit 0\n`, { mode: 0o755 });
      setGitConfig(repo, "diff.x.textconv", script);
      setGitConfig(repo, "diff.x.command", script);
      fs.writeFileSync(path.join(repo, ".gitattributes"), "f.txt diff=x\n");
      fs.writeFileSync(path.join(repo, "f.txt"), "one\n");
      const commit = ["-c", "user.name=rks-test", "-c", "user.email=rks-test@example.invalid", "-c", "commit.gpgsign=false"];
      realGitIn(repo, ["add", "."]);
      realGitIn(repo, [...commit, "commit", "-q", "-m", "one"]);
      fs.writeFileSync(path.join(repo, "f.txt"), "two\n");
      realGitIn(repo, [...commit, "commit", "-q", "-am", "two"]);
      fs.writeFileSync(path.join(repo, "f.txt"), "three\n");
      return repo;
    }

    function realGitRun(repo, args) {
      return spawnSync("git", args, { cwd: repo, env: hermeticEnv(), encoding: "utf8", timeout: 10_000 });
    }

    it("redirects program-running options on git rev-parse", () => {
      expectRedirected("git rev-parse --ext-diff");
      expectRedirected("git rev-parse --textconv");
      expectRedirected("git rev-parse --show-signature");
      expectRedirected("git rev-parse --format=%G?");
      expectRedirected("git rev-parse --pretty=format:%GS");
      expectRedirected("git rev-parse --submodule=diff");
    });

    it("redirects quoted, split-quote and abbreviated program-running options on git rev-parse", () => {
      expectRedirected('git rev-parse "--ext-diff"');
      expectRedirected("git rev-parse --t''extconv");
      expectRedirected("git rev-parse --ext");
      expectRedirected("git rev-parse --textc");
    });

    it("keeps program-running options on removed verbs and on git branch redirected", () => {
      expectRedirected("git diff --ext-diff");
      expectRedirected("git log -p --ext-diff");
      expectRedirected("git show --ext-diff HEAD");
      expectRedirected("git diff --textconv");
      expectRedirected("git log -p --textconv");
      expectRedirected("git log --show-signature");
      expectRedirected("git show --show-signature HEAD");
      expectRedirected("git log --format=%G?");
      expectRedirected("git log --pretty=format:%GS");
      expectRedirected("git diff --submodule=diff");
      expectRedirected('git diff "--ext-diff"');
      expectRedirected("git log --t''extconv");
      expectRedirected("git log --ext");
      expectRedirected("git diff --textc");
      expectRedirected("git status --ext-diff");
      expectRedirected("git branch --ext-diff");
    });

    it("still admits git rev-parse, name-listing git branch, gh run view and the vitest report script with no program-running config or environment", () => {
      expectAllowed("git rev-parse --show-toplevel");
      expectAllowed("git rev-parse --abbrev-ref HEAD");
      expectAllowed("git rev-parse --is-inside-work-tree");
      expectAllowed("git branch");
      expectAllowed("git branch --list");
      expectAllowed("git branch --show-current");
      expectAllowed("gh run view 123 --log");
      expectAllowed("node scripts/analyze-vitest-report.mjs");
    });

    it("redirects git rev-parse and git branch when the repo config sets a program-running key", () => {
      expect(PROGRAM_CONFIG).toHaveLength(14);
      for (const [key, value] of PROGRAM_CONFIG) {
        const repo = repoWithConfig(key, value);
        for (const cmd of ADMITTED_GIT) {
          const r = runBashHook(cmd, { repo });
          expect(r.stdout, `${key} must redirect: ${cmd}`).not.toBe("");
          expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, `${key}: ${cmd}`).toBe("deny");
        }
      }
    });

    it("still admits git rev-parse --show-toplevel when core.fsmonitor is false", () => {
      expectAllowed("git rev-parse --show-toplevel", { repo: repoWithConfig("core.fsmonitor", "false") });
    });

    it("redirects git rev-parse and git branch when the git config cannot be read", () => {
      const repo = malformedRepo();
      expectRedirected("git rev-parse --show-toplevel", { repo });
      expectRedirected("git branch --show-current", { repo });
    });

    it("keeps plain git diff, log -p, show, status and log -p --ext-diff redirected in a repo with diff drivers configured", () => {
      const repo = driverRepo(path.join(tmpProjectDir, "unused-marker"));
      expectRedirected("git diff", { repo });
      expectRedirected("git log -p", { repo });
      expectRedirected("git show", { repo });
      expectRedirected("git status", { repo });
      expectRedirected("git log -p --ext-diff", { repo });
    });

    it("config and environment layers leave gh run and the vitest report script admitted", () => {
      const pagerRepo = repoWithConfig("core.pager", "cat");
      expectAllowed("gh run view 123 --log", { repo: pagerRepo });
      expectAllowed("node scripts/analyze-vitest-report.mjs", { repo: pagerRepo });
      expectAllowed("gh run view 123 --log", { env: { GIT_PAGER: "cat" } });
      expectAllowed("node scripts/analyze-vitest-report.mjs", { env: { GIT_PAGER: "cat" } });
      expectAllowed("gh run view 123 --log", { env: { PAGER: "cat" } });
      expectAllowed("node scripts/analyze-vitest-report.mjs", { env: { PAGER: "cat" } });
    });

    it("redirects git rev-parse and git branch when a program-running git variable is in the hook environment", () => {
      expect(PROGRAM_ENV).toHaveLength(7);
      for (const name of PROGRAM_ENV) {
        const env = { [name]: "x" };
        for (const cmd of ["git rev-parse --show-toplevel", "git branch --show-current", "git diff"]) {
          const r = runBashHook(cmd, { env });
          expect(r.stdout, `${name} must redirect: ${cmd}`).not.toBe("");
          expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, `${name}: ${cmd}`).toBe("deny");
        }
      }
    });

    it("keeps global-option and env-prefix routes redirected", () => {
      expectRedirected("git -c diff.external=x diff");
      expectRedirected("git --paginate log");
      expectRedirected("git -p log");
      expectRedirected("git --exec-path=x log");
      expectRedirected("GIT_EXTERNAL_DIFF=x git diff");
      expectRedirected("env GIT_EXTERNAL_DIFF=x git diff");
    });

    it("redirect instructions name the program-running option exclusion", () => {
      const r = runBashHook("npm run build");
      const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
      expect(ctx).toContain("--ext-diff");
      expect(ctx).toContain("--textconv");
    });

    it("CLAUDE.md Bash section names the program-running option and config exclusion", () => {
      const md = fs.readFileSync(path.join(PROJECT_ROOT, "CLAUDE.md"), "utf8");
      const start = md.indexOf("### Bash is the exception");
      expect(start).toBeGreaterThan(-1);
      const eol = md.indexOf("\n", start);
      const next = md.slice(eol).search(/^#{2,3} /m);
      const section = md.slice(start, next === -1 ? undefined : eol + next).replace(/\s+/g, " ");
      expect(section).toContain("--ext-diff");
      expect(section).toContain("--textconv");
      expect(section).toContain("diff.external");
    });

    it("hook source does not reintroduce read-only regardless of trailing args", () => {
      expect(fs.readFileSync(HOOK, "utf8")).not.toContain("read-only regardless of trailing args");
    });

    it("real git runs a diff textconv driver on plain git diff and git log -p", () => {
      const marker = path.join(tmpProjectDir, "textconv-marker");
      const repo = driverRepo(marker);
      expect(fs.existsSync(marker)).toBe(false);
      const diff = realGitRun(repo, ["diff"]);
      expect(diff.error).toBeUndefined();
      expect(diff.status, diff.stderr).toBe(0);
      expect(fs.existsSync(marker), "git diff ran the textconv driver").toBe(true);
      fs.rmSync(marker);
      const log = realGitRun(repo, ["log", "-p"]);
      expect(log.error).toBeUndefined();
      expect(log.status, log.stderr).toBe(0);
      expect(fs.existsSync(marker), "git log -p ran the textconv driver").toBe(true);
    });

    it("real git runs a diff command driver on git log -p --ext-diff", () => {
      const marker = path.join(tmpProjectDir, "extdiff-marker");
      const repo = driverRepo(marker);
      const r = realGitRun(repo, ["-c", "diff.x.textconv=", "log", "-p", "--ext-diff", "--no-textconv"]);
      expect(r.error).toBeUndefined();
      expect(r.status, r.stderr).toBe(0);
      expect(fs.existsSync(marker), "git log -p --ext-diff ran the diff command driver").toBe(true);
    });

    it("the canonical and template hook copies are byte-identical", () => {
      const canonical = fs.readFileSync(HOOK);
      const template = fs.readFileSync(path.join(PROJECT_ROOT, "templates", "generic", ".routekit", "hooks", "write", "redirect-bash-to-governor.mjs"));
      expect(template.equals(canonical)).toBe(true);
    });

    it("RKS_GUARDRAILS=off still redirects under program-running config and environment", () => {
      const repo = repoWithConfig("core.pager", "cat");
      const env = { GIT_PAGER: "cat", PAGER: "cat" };
      for (const cmd of ["git rev-parse --show-toplevel", "git rev-parse --ext-diff"]) {
        expectRedirected(cmd, { repo, env, guardrails: "off" });
      }
    });

    it("reads the git config for both the payload cwd and CLAUDE_PROJECT_DIR when they differ", () => {
      const cleanA = makeGitRepo();
      const cleanB = makeGitRepo();
      const pagerC = repoWithConfig("core.pager", "cat");
      expectAllowed("git rev-parse --show-toplevel", { cwd: cleanA, projectDir: cleanB, spawnCwd: pagerC });
      expectRedirected("git rev-parse --show-toplevel", { cwd: repoWithConfig("core.pager", "cat"), projectDir: cleanB, spawnCwd: cleanB });
      expectRedirected("git rev-parse --show-toplevel", { cwd: cleanA, projectDir: repoWithConfig("core.pager", "cat"), spawnCwd: cleanA });
      expectRedirected("git rev-parse --show-toplevel", { cwd: cleanA, projectDir: malformedRepo(), spawnCwd: cleanA });
    });

    it("falls back to CLAUDE_PROJECT_DIR without a payload cwd and redirects when neither is present", () => {
      const clean = makeGitRepo();
      const pager = repoWithConfig("core.pager", "cat");
      expectAllowed("git rev-parse --show-toplevel", { omitCwd: true, projectDir: clean, spawnCwd: pager });
      expectRedirected("git rev-parse --show-toplevel", { omitCwd: true, projectDir: pager, spawnCwd: clean });
      expectRedirected("git rev-parse --show-toplevel", { omitCwd: true, unsetProjectDir: true, spawnCwd: clean });
    });

    it("redirects when the git config read times out", () => {
      const fakeBin = path.join(tmpProjectDir, "fake-git-bin");
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.writeFileSync(path.join(fakeBin, "git"), "#!/bin/sh\nexec sleep 120\n", { mode: 0o755 });
      const env = { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` };
      for (const cmd of ["git rev-parse --show-toplevel", "git branch --show-current"]) {
        const r = runBashHook(cmd, { env, timeout: 30_000 });
        expect(r.error, cmd).toBeUndefined();
        expect(r.exitCode, cmd).toBe(0);
        expect(r.stdout, `${cmd} must redirect`).not.toBe("");
        expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, cmd).toBe("deny");
      }
    });
  });

  describe("git config read follows includes and refuses GIT_CONFIG (backlog.fix.shell-bash-git-config-read-includes)", () => {
    const ADMITTED = ["git branch --show-current", "git rev-parse --show-toplevel"];
    const PAGER_FILE = "[core]\n\tpager = cat\n";

    function writeIncluded(name, content) {
      const file = path.join(tmpProjectDir, name);
      fs.writeFileSync(file, content);
      return file;
    }

    /** Real git config --get for key in repo, hermetic; returns { status, value }. */
    function gitGet(repo, flag, key, env = {}) {
      const r = spawnSync("git", ["config", flag, "--get", key], {
        cwd: repo, env: hermeticEnv(env), encoding: "utf8", timeout: 10_000,
      });
      if (r.error) throw r.error;
      return { status: r.status, value: (r.stdout || "").trim() };
    }

    it("config read passes --includes to git config --list", () => {
      const fakeBin = path.join(tmpProjectDir, "fake-git-argv-bin");
      fs.mkdirSync(fakeBin, { recursive: true });
      const log = path.join(tmpProjectDir, "fake-git-argv.log");
      fs.writeFileSync(path.join(fakeBin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`, { mode: 0o755 });
      const env = { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` };
      const r = runBashHook("git branch --show-current", { env, timeout: 30_000 });
      expect(r.error).toBeUndefined();
      const calls = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
      const configRead = calls.find((c) => c.split(" ")[0] === "config");
      expect(configRead, `recorded calls: ${JSON.stringify(calls)}`).toBeDefined();
      const argv = configRead.split(" ");
      for (const a of ["config", "--list", "--includes", "-z"]) expect(argv).toContain(a);
    });

    it("redirects admitted git forms when core.pager is reached only through include.path in the repo config", () => {
      const repo = makeGitRepo();
      setGitConfig(repo, "include.path", writeIncluded("inc-repo-pager.gitconfig", PAGER_FILE));
      expect(gitGet(repo, "--no-includes", "core.pager").value).toBe("");
      expect(gitGet(repo, "--includes", "core.pager").value).toBe("cat");
      for (const cmd of ADMITTED) expectRedirected(cmd, { repo });
    });

    it("redirects admitted git forms when core.pager is reached only through includeIf gitdir in the repo config", () => {
      const repo = makeGitRepo();
      const inc = writeIncluded("inc-if-pager.gitconfig", PAGER_FILE);
      fs.appendFileSync(path.join(repo, ".git", "config"),
        `[includeIf "gitdir:${fs.realpathSync(repo)}/"]\n\tpath = ${inc}\n`);
      expect(gitGet(repo, "--no-includes", "core.pager").value).toBe("");
      expect(gitGet(repo, "--includes", "core.pager").value).toBe("cat");
      for (const cmd of ADMITTED) expectRedirected(cmd, { repo });
    });

    it("redirects admitted git forms when core.pager is reached only through include.path in the global config", () => {
      const sharedHome = path.join(tmpProjectDir, "home");
      const ac4Home = fs.mkdtempSync(path.join(tmpProjectDir, "home-ac4-"));
      const inc = path.join(ac4Home, "pager.gitconfig");
      fs.writeFileSync(inc, PAGER_FILE);
      fs.writeFileSync(path.join(ac4Home, ".gitconfig"), `[include]\n\tpath = ${inc}\n`);
      const env = { HOME: ac4Home, XDG_CONFIG_HOME: path.join(ac4Home, ".config") };
      const repo = makeGitRepo();
      expect(gitGet(repo, "--includes", "core.pager", env).value).toBe("cat");
      for (const cmd of ADMITTED) expectRedirected(cmd, { repo, env });
      expect(fs.existsSync(path.join(sharedHome, ".gitconfig"))).toBe(false);
    });

    it("redirects admitted git forms when GIT_CONFIG is set in the hook environment", () => {
      const benign = writeIncluded("git-config-env-benign.gitconfig", "[user]\n\tname = Test\n");
      for (const cmd of ADMITTED) expectRedirected(cmd, { env: { GIT_CONFIG: benign } });
    });

    it("still admits git branch --show-current when include.path reaches only a benign key", () => {
      const repo = makeGitRepo();
      setGitConfig(repo, "include.path", writeIncluded("inc-benign.gitconfig", "[user]\n\tname = Test\n"));
      expect(gitGet(repo, "--includes", "user.name").value).toBe("Test");
      expectAllowed("git branch --show-current", { repo });
    });

    it("redirect instructions name bare GIT_CONFIG", () => {
      const r = runBashHook("git status");
      const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
      expect(ctx).toMatch(/\bGIT_CONFIG(?!_)/);
    });

    it("CLAUDE.md Bash section names GIT_CONFIG and include.path and includeIf", () => {
      const md = fs.readFileSync(path.join(PROJECT_ROOT, "CLAUDE.md"), "utf8");
      const start = md.indexOf("### Bash is the exception");
      expect(start).toBeGreaterThan(-1);
      const rest = md.slice(start + 1);
      const next = rest.search(/\n#{2,3} /);
      const section = next === -1 ? rest : rest.slice(0, next);
      expect(section).toContain("`GIT_CONFIG`");
      expect(section).toContain("include.path");
      expect(section).toContain("includeIf");
    });
  });

  it("RKS_GUARDRAILS=off does not let mutating gh through: it is redirected as with the variable on", () => {
    expectRedirected("gh pr merge 5", { guardrails: "off" });
  });
});
