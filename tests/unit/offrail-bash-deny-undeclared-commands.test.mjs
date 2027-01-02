/**
 * backlog.fix.offrail-bash-deny-undeclared-commands: off-rail, block-git-during-off-rail denies every
 * Bash/Shell command that routeGitWrite does not route, with reason offrail_bash_undeclared.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTECTED_CONFIG_PATHS, PROTECTED_STATE_PATHS } from "../../packages/hooks/lib/protected-rks-paths.mjs";
import { isOffRailSession, deployedEqualsCommitted } from "../helpers/off-rail-deployed-hooks.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOOKS_SRC = path.join(ROOT, "packages", "hooks");
const REL = path.join("system", "block-git-during-off-rail.mjs");
const CANONICAL = path.join(HOOKS_SRC, REL);
const DEPLOYED = path.join(ROOT, ".routekit", "hooks", REL);
const TEMPLATE = path.join(ROOT, "templates", "generic", ".routekit", "hooks", REL);
const TOKEN = "offrail_bash_undeclared";
const AC1 = [
  "npx vitest run --config vitest.config.unit.mjs tests/unit/x.test.mjs",
  "npm run sync-hooks",
  "node scripts/sync-hooks.mjs",
  "ls",
  "pwd",
  "cat README.md",
  "echo hi",
  "true",
  "git status",
  "git diff",
  "git log",
  'bash -c "ls"',
];

const temps = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true });
});

const SCOPE = { tier: "build-only", writeMode: "scoped", allowedFiles: ["src/allowed.mjs"], problemId: "backlog.fix.x", sessionId: "s1" };

// Off-rail fixtures carry a valid .rks/active-scope.json by default, so the deny is offrail_bash_undeclared
// (AC14); scope: false leaves it out, so the deny is offrail_bash_no_session (AC12).
function makeRoot({ offRail = true, scope = true } = {}) {
  const root = tmp("rks-undeclared-root-");
  if (offRail) fs.mkdirSync(path.join(root, ".routekit", "hooks.bak"), { recursive: true });
  if (scope) writeScope(root, SCOPE);
  return root;
}

function run(hook, root, payload) {
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: root,
      CURSOR_PROJECT_DIR: root,
      RKS_PROJECT_ID: "test-project",
      RKS_GUARDRAILS: "",
      RKS_CURSOR_NATIVE_HOOK: "",
    },
  });
  let out = null;
  try {
    out = r.stdout ? JSON.parse(r.stdout) : null;
  } catch {
    out = null;
  }
  const hso = (out && out.hookSpecificOutput) || {};
  return {
    code: r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    decision: hso.permissionDecision,
    reason: hso.permissionDecisionReason || "",
    context: hso.additionalContext || "",
  };
}

const bash = (command, root) => ({ tool_name: "Bash", tool_input: { command }, cwd: root });
const shell = (command, root) => ({ tool_name: "Shell", tool_input: { command }, cwd: root });
const allowed = (r) => r.code === 0 && r.stdout.trim() === "";
const denied = (r) => !allowed(r) && (r.decision === "deny" || r.code === 2);
const MARK = "ZQXMARK7f3a";
const MARK_CMDS = [
  `echo ${MARK}`,
  `cat ${MARK}/README.md`,
  `npx vitest run --config vitest.config.unit.mjs tests/unit/${MARK}.test.mjs`,
  `ls ${MARK}`,
];
const echoes = (r, cmd) => [r.stdout, r.stderr].some((s) => s.includes(MARK) || s.includes(cmd));

function writeScope(root, body) {
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "active-scope.json"), JSON.stringify(body));
}

function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function hookCopy(kind) {
  const dir = tmp("rks-undeclared-copy-");
  if (kind === "lone") {
    fs.mkdirSync(path.join(dir, "system"), { recursive: true });
    fs.copyFileSync(CANONICAL, path.join(dir, REL));
    return path.join(dir, REL);
  }
  fs.cpSync(path.join(HOOKS_SRC, "system"), path.join(dir, "system"), { recursive: true });
  fs.cpSync(path.join(HOOKS_SRC, "lib"), path.join(dir, "lib"), { recursive: true });
  if (kind === "no-lib") fs.rmSync(path.join(dir, "lib", "protected-rks-paths.mjs"));
  if (kind === "no-output") fs.rmSync(path.join(dir, "system", "hook-output.mjs"));
  return path.join(dir, REL);
}

describe("offrail-bash-deny-undeclared-commands", () => {
  it("denies every AC1 command sent as Bash with offrail_bash_undeclared", () => {
    const root = makeRoot();
    const wrong = AC1.map((cmd) => [cmd, run(CANONICAL, root, bash(cmd, root))])
      .filter(([, r]) => !(r.code === 0 && r.decision === "deny" && r.reason.includes(TOKEN)))
      .map(([cmd]) => cmd);
    expect(wrong).toEqual([]);
  });

  it("denies every AC1 command sent as the Cursor Shell tool with offrail_bash_undeclared", () => {
    const root = makeRoot();
    const wrong = AC1.map((cmd) => [cmd, run(CANONICAL, root, shell(cmd, root))])
      .filter(([, r]) => !(r.decision === "deny" && r.reason.includes(TOKEN)))
      .map(([cmd]) => cmd);
    expect(wrong).toEqual([]);
  });

  it("denies wrapped, quoted and empty commands with offrail_bash_undeclared", () => {
    const root = makeRoot();
    const cmds = ["sh -c 'npm test'", "env ls", "command ls", '"ls"', "'npm' test", "echo 'run git push later'", "", "   "];
    const payloads = [...cmds.map((c) => bash(c, root)), { tool_name: "Bash", cwd: root }];
    const wrong = payloads
      .map((p) => [JSON.stringify(p), run(CANONICAL, root, p)])
      .filter(([, r]) => !(r.decision === "deny" && r.reason.includes(TOKEN)))
      .map(([p]) => p);
    expect(wrong).toEqual([]);
  });

  it("denies a Cursor Shell payload whose top-level cwd is empty with offrail_bash_undeclared", () => {
    const root = makeRoot();
    const base = { hook_event_name: "preToolUse", tool_name: "Shell", cwd: "", cursor_version: "3.33.23" };
    const wrong = [];
    for (const tool_input of [{ command: "ls", cwd: root }, { command: "ls", working_directory: root }]) {
      const r = run(CANONICAL, root, { ...base, tool_input });
      if (allowed(r) || r.decision !== "deny" || !r.reason.includes(TOKEN) || /no absolute cwd/.test(r.reason)) {
        wrong.push(JSON.stringify(tool_input));
      }
    }
    expect(wrong).toEqual([]);
  });

  it("keeps git write routing and the looking-form refusal ahead of the undeclared deny", () => {
    const root = makeRoot();
    const rows = [
      ["git commit -m x", /agent: mcp__rks__rks_guardrails_on/],
      ["git push", /agent: mcp__rks__rks_guardrails_on/],
      ["git reset --hard", /agent: mcp__rks__rks_guardrails_abort/],
      ["git checkout -- .", /agent: mcp__rks__rks_guardrails_abort/],
    ];
    const wrong = [];
    for (const [cmd, agent] of rows) {
      const r = run(CANONICAL, root, bash(cmd, root));
      if (r.decision !== "deny" || !agent.test(r.context) || `${r.reason}${r.context}`.includes(TOKEN)) wrong.push(cmd);
    }
    for (const cmd of ["git stash list", "git apply --check p.diff"]) {
      const r = run(CANONICAL, root, bash(cmd, root));
      if (r.decision !== "deny" || !/only looks/.test(r.reason) || `${r.reason}${r.context}`.includes(TOKEN)) wrong.push(cmd);
    }
    expect(wrong).toEqual([]);
  });

  it("deny text states nothing ran, the session is open, explains CLAUDE_ENV_FILE and names the rails and the amendment route", () => {
    const root = makeRoot();
    const r = run(CANONICAL, root, bash("ls", root));
    const text = `${r.reason}\n${r.context}`;
    expect(text).toContain(TOKEN);
    expect(text).toMatch(/nothing was run/i);
    expect(text).toMatch(/still open/i);
    expect(text).toContain("CLAUDE_ENV_FILE");
    expect(text).toMatch(/shell code before every Bash command/i);
    expect(text).toMatch(/not given/i);
    expect(text).toMatch(/QA and ARCH/);
    for (const s of ["rks_offrail_run", "rks_offrail_git_read", "## Off-rail Commands", "Read", "Edit", "Write", "rks_git_state", "rks_stash", "list", "rks_guardrails_review_preview", "rks_guardrails_on", "rks_guardrails_abort"]) {
      expect(text, s).toContain(s);
    }
  });

  it("deny text gives no run-it-directly advice and no claim that no tool can do it", () => {
    const root = makeRoot();
    const r = run(CANONICAL, root, bash("ls", root));
    const text = `${r.reason}\n${r.context}`;
    expect(text).toContain(TOKEN);
    for (const re of [/run (it|the command|this command) directly/i, /no (rks )?tool (can|does|shows|checks)/i, /ask the user to run/i, /in your terminal/i, /disable (the )?hooks/i]) {
      expect(text, String(re)).not.toMatch(re);
    }
  });

  it("denies every command when hook-output.mjs or protected-rks-paths.mjs cannot load", () => {
    const root = makeRoot();
    const setups = [
      ["no-lib", /protected-rks-paths\.mjs/],
      ["no-output", /hook-output\.mjs/],
      ["lone", /hook-output\.mjs/],
    ];
    const wrong = [];
    for (const [kind, module] of setups) {
      const hook = hookCopy(kind);
      for (const cmd of ["ls", "echo hi", "npx vitest run", "git status"]) {
        const r = run(hook, root, bash(cmd, root));
        if (r.decision !== "deny" || !r.reason.includes(TOKEN) || !module.test(r.reason)) wrong.push(`${kind}: ${cmd}`);
      }
      if (allowed(run(hook, root, bash("git commit -m x", root)))) wrong.push(`${kind}: git commit -m x`);
    }
    expect(wrong).toEqual([]);
  });

  it("exits 0 with no output for every command when off-rail is positively inactive", () => {
    const root = makeRoot({ offRail: false });
    const hooks = [CANONICAL, hookCopy("no-lib"), hookCopy("no-output"), hookCopy("lone")];
    const wrong = [];
    for (const hook of hooks) {
      for (const cmd of AC1) {
        for (const p of [bash(cmd, root), shell(cmd, root)]) {
          if (!allowed(run(hook, root, p))) wrong.push([hook, p.tool_name, cmd]);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("denies fail-closed when the undeclared deny step throws", () => {
    const root = makeRoot();
    const src = fs.readFileSync(CANONICAL, "utf8");
    expect(src).toContain("function denyOffRailBash(");
    const hook = hookCopy("whole");
    fs.writeFileSync(
      hook,
      src.replace(
        "function denyOffRailBash(",
        "function denyOffRailBash() { throw new Error(\"injected undeclared failure\"); }\nfunction denyOffRailBashOriginal(",
      ),
    );
    const r = run(hook, root, bash("ls", root));
    expect(allowed(r)).toBe(false);
    const failClosed = r.code === 2 && r.stderr.includes("block-git-during-off-rail") && /fail-closed/i.test(r.stderr);
    expect(failClosed || r.decision === "deny").toBe(true);
  });

  it("every command class denied before the change is still denied", () => {
    const root = makeRoot();
    const payloads = [
      bash("npx json -I -f .rks/project.json -e 'x=1'", root),
      bash("cd .rks", root),
      bash('cd "$X" && cp a b', root),
      bash("cp a .r(k)s/state/x", root),
      { tool_name: "Bash", tool_input: { command: "npm test" } },
      bash("python3 - <<'EOF'\nimport os\nos.system('git push')\nEOF", root),
      bash("git stash list", root),
      bash("git commit -m x", root),
    ];
    const wrong = payloads
      .map((p) => [p.tool_input.command, run(CANONICAL, root, p)])
      .filter(([, r]) => allowed(r) || !(r.decision === "deny" || r.code === 2))
      .map(([cmd]) => cmd);
    expect(wrong).toEqual([]);
  });

  it("header comment states every off-rail Bash command is denied and why", () => {
    const src = fs.readFileSync(CANONICAL, "utf8");
    expect(src).not.toContain("Git read commands (status, diff, log, branch --list, show) are always allowed.");
    const header = src.slice(0, src.indexOf("\nimport "));
    expect(header).toContain("off-rail Bash/Shell command is denied");
    expect(header).toContain("CLAUDE_ENV_FILE");
    expect(header).toContain("no allow list");
    expect(header).toContain("offrail_bash_no_session");
  });

  it("the deployed and template copies are byte-identical to the canonical hook", () => {
    const canonical = fs.readFileSync(CANONICAL);
    expect(fs.readFileSync(TEMPLATE).equals(canonical)).toBe(true);
    // AC9 timing: .routekit/hooks is written by rks_guardrails_on's hook deploy at ship, so during an off-rail
    // session (isOffRailSession) the deployed copy must still be exactly HEAD's committed copy; outside one, CI
    // included, it must equal canonical. @see backlog.fix.offrail-deployed-hook-witnesses-session-state
    const deployedOk = isOffRailSession(ROOT)
      ? deployedEqualsCommitted(ROOT, REL)
      : fs.readFileSync(DEPLOYED).equals(canonical);
    expect(deployedOk).toBe(true);
  });

  it("CLAUDE.md off-rail sequence and paragraph route tests, sync-hooks and git reads through the rails", () => {
    const md = fs.readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8");
    const start = md.indexOf("**Off-rail build sequence**");
    const end = md.indexOf("## Per-project `offRail` config", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const region = md.slice(start, end);
    for (const s of ["rks_offrail_run", "sync-hooks", "rks_offrail_git_read", "CLAUDE_ENV_FILE", "## Off-rail Commands", "rks_stash({ projectId, action"]) {
      expect(region, s).toContain(s);
    }
    const previewAt = region.indexOf("rks_guardrails_review_preview");
    const onAt = region.indexOf("4. `rks_guardrails_on");
    expect(previewAt).toBeGreaterThan(-1);
    expect(onAt).toBeGreaterThan(previewAt);
  });

  it("CLAUDE.md Test Execution names rks_offrail_run as the off-rail route", () => {
    const md = fs.readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8");
    const start = md.indexOf("## Test Execution");
    const end = md.indexOf("## Singleton Rule", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(md.slice(start, end)).toContain("rks_offrail_run");
  });

  it("AC10 the undeclared deny echoes no part of the command on the main path", () => {
    const root = makeRoot();
    const wrong = [];
    for (const cmd of MARK_CMDS) {
      for (const p of [bash(cmd, root), shell(cmd, root)]) {
        const r = run(CANONICAL, root, p);
        if (!(r.decision === "deny" && r.reason.includes(TOKEN)) || echoes(r, cmd)) wrong.push([p.tool_name, cmd]);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("AC10 the builtin-only fallback deny echoes no part of the command", () => {
    const root = makeRoot();
    const wrong = [];
    for (const kind of ["no-lib", "no-output", "lone"]) {
      const hook = hookCopy(kind);
      for (const cmd of MARK_CMDS) {
        const r = run(hook, root, bash(cmd, root));
        if (!(r.decision === "deny" && r.reason.includes(TOKEN)) || echoes(r, cmd)) wrong.push([kind, cmd]);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("AC10 no file written under the project root or the hook copy holds the command marker", () => {
    const root = makeRoot();
    const copy = hookCopy("no-lib");
    for (const cmd of MARK_CMDS) {
      run(CANONICAL, root, bash(cmd, root));
      run(copy, root, bash(cmd, root));
    }
    const dirs = [root, path.dirname(path.dirname(copy))];
    const hits = dirs.flatMap((d) => filesUnder(d)).filter((f) => fs.readFileSync(f, "utf8").includes(MARK));
    expect(hits).toEqual([]);
  });

  it("AC10 a throw from the undeclared deny step carries no command text to stdout or stderr", () => {
    const root = makeRoot();
    const src = fs.readFileSync(CANONICAL, "utf8");
    expect(src).toContain("function denyOffRailBash(");
    const hook = hookCopy("whole");
    fs.writeFileSync(
      hook,
      src.replace(
        "function denyOffRailBash(",
        "function denyOffRailBash() { throw new Error(\"injected fixed failure\"); }\nfunction denyOffRailBashOriginal(",
      ),
    );
    const cmd = `echo ${MARK}`;
    const r = run(hook, root, bash(cmd, root));
    expect(allowed(r)).toBe(false);
    expect(echoes(r, cmd)).toBe(false);
  });

  it("superseded git read, environment, wrapper and HEAD-moving rows are denied", () => {
    const root = makeRoot();
    const cmds = [
      "git log -p",
      "git show HEAD",
      "git branch --list",
      "git rev-parse --abbrev-ref HEAD",
      "git -c diff.external=/tmp/x diff",
      "git --config-env=core.pager=X log",
      "GIT_PAGER=/tmp/x git log",
      "GIT_EXTERNAL_DIFF=/tmp/x git diff",
      "/usr/bin/git status",
      "command git diff",
      "env git log",
      'bash -c "git log"',
      "git fetch",
      "git difftool -x /tmp/x",
      "git tag -l",
      `node -e "console.log('git log')"`,
      "git checkout main",
      "git checkout -",
      "git checkout --detach main",
      "git checkout 1a2b3c4",
      "git switch main",
      "git switch -",
      "git switch -d main",
      "git -C . checkout main",
      "git pull",
      "git pull origin main",
      "git bisect start",
      "git update-ref HEAD 1a2b3c4",
      "git symbolic-ref HEAD refs/heads/other",
      "g$x commit -m m",
    ];
    const wrong = cmds.filter((c) => !denied(run(CANONICAL, root, bash(c, root))));
    expect(wrong).toEqual([]);
  });

  it("superseded shell-expansion rows are denied with and without a scope", () => {
    const cmds = [
      "cp a .rks/$S/x",
      'cp a "$P"',
      "cp a ${P}",
      "cp a .rks/$(printf act)ive-scope.json",
      "cp a .rks/`printf act`ive-scope.json",
      "cp a $'\\x2erks/active-scope.json'",
      'cp a $"x"',
      "cp a .rks/x$((1))",
      "bash -c 'cp a $P'",
      "${x}d .rks && cp a state/x",
      "`printf cp` a .rks/x",
      "cp a ~+/x",
      "cp a ~-/x",
      "cp a ~1/x",
      "ls ~/x",
      "X=~/y cp a b",
    ];
    const wrong = [];
    for (const scope of [null, { writeMode: "scoped", allowedFiles: [".rks/project.json"] }]) {
      const root = makeRoot({ scope: false });
      if (scope) writeScope(root, scope);
      for (const c of cmds) {
        if (!denied(run(CANONICAL, root, bash(c, root)))) wrong.push([scope ? "scoped" : "unscoped", c]);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("superseded glob and brace rows are denied in every cwd, scope and symlink layout", () => {
    const wrong = [];
    const check = (root, cmd, cwd = root) => {
      if (!denied(run(CANONICAL, root, { tool_name: "Bash", tool_input: { command: cmd }, cwd }))) wrong.push(cmd);
    };
    const plain = makeRoot();
    const spellings = [...PROTECTED_CONFIG_PATHS, ...PROTECTED_STATE_PATHS].flatMap((p) => [
      `cp a ${p.endsWith("/") ? `${p.slice(0, -2)}?/` : `${p.slice(0, -1)}?`}`,
      `cp a {${p},x}`,
    ]);
    for (const cmd of [
      "cp a .rks/act*-scope.json",
      "cp a .rks/active-scope.js?n",
      "cp a .rks/[a]ctive-scope.json",
      "cp a .rks/{active-scope,x}.json",
      "cp a .r*/active-scope.json",
      "cp a */active-scope.json",
      "cp a **/*.json",
      "ls *",
      "cp a */act*-scope.json",
      "cp a '.rks/act*-scope.json'",
      'cp a ".rks/act*-scope.json"',
      "cp a .rks/zz-pl*.json",
      ...spellings,
    ]) {
      check(plain, cmd);
    }
    const scoped = makeRoot();
    writeScope(scoped, { writeMode: "scoped", allowedFiles: [".rks/project.json"] });
    for (const cmd of [
      "npx json -I -f .rks/proj*.json -e 'x=1'",
      "npx json -I -f .rks/{project,x}.json -e 'x=1'",
      "npx json -I -f .rks/project.json -e 'x=1' src/*.ts",
      "cat .rks/project.json .rks/proj*.json",
    ]) {
      check(scoped, cmd);
    }
    const deep = makeRoot();
    fs.mkdirSync(path.join(deep, "sub"), { recursive: true });
    fs.mkdirSync(path.join(deep, "a", "b"), { recursive: true });
    check(deep, `cd .. && cd ${deep} && cp a .rks/act*-scope.json`, path.join(deep, "sub"));
    check(deep, `pushd ${deep} && cp a .r*/active-scope.json`, path.join(deep, "sub"));
    check(deep, `pushd ${deep} && cp a .r*/act*-scope.json`, path.join(deep, "sub"));
    check(deep, "cd .. && cp a ../.r*/active-scope.json", path.join(deep, "a", "b"));
    check(deep, "cd .. && cp a ../.r*/act*-scope.json", path.join(deep, "a", "b"));
    for (const target of [".rks", "."]) {
      const root = makeRoot();
      fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
      fs.symlinkSync(path.resolve(root, target), path.join(root, "build"));
      check(root, "rm -rf build/*");
    }
    expect(wrong).toEqual([]);
  });

  it("superseded write-target rows are denied in a scoped and a read-only session", () => {
    const wrong = [];
    const scoped = makeRoot();
    writeScope(scoped, { writeMode: "scoped", allowedFiles: ["src/a.ts"] });
    for (const cmd of [
      "echo x > src/b.ts",
      "echo x >> notes/x.md",
      "printf x | tee .rks/prompts/x.md",
      "sed -i 's/a/b/' src/b.ts",
      "cp src/a.ts .routekit/hooks/system/x.mjs",
      "mv src/a.ts src/c.ts",
      "rm src/b.ts",
      "touch src/new.ts",
      "cd src && echo x > b.ts",
      "echo x > ../outside.txt",
      "echo x > /tmp/x",
      `node -e "require('fs').writeFileSync('src/a.ts','x')"`,
      `python3 -c "open('src/b.ts','w').write('x')"`,
      'bash -c "echo x > src/a.ts"',
      "find . -name x -delete",
      "xargs rm < list",
      'echo "x > src/b.ts',
      "echo x > src/a.ts",
      "sed -i 's/a/b/' src/a.ts",
    ]) {
      if (!denied(run(CANONICAL, scoped, bash(cmd, scoped)))) wrong.push(["scoped", cmd]);
    }
    const readOnly = makeRoot();
    writeScope(readOnly, { writeMode: "read-only", allowedFiles: [] });
    if (!denied(run(CANONICAL, readOnly, bash("echo x > docs/x.md", readOnly)))) wrong.push(["read-only", "echo x > docs/x.md"]);
    expect(wrong).toEqual([]);
  });

  it("superseded snapshot rows are denied for a command whose first word may be a replayed alias or function", () => {
    const root = makeRoot();
    const wrong = ["gco main", "ll", "gs", "g commit -m x"].filter((c) => !denied(run(CANONICAL, root, bash(c, root))));
    expect(wrong).toEqual([]);
  });

  it("superseded fallback rows are denied when a hook library cannot load", () => {
    const root = makeRoot();
    const wrong = [];
    for (const kind of ["no-lib", "no-output"]) {
      const hook = hookCopy(kind);
      for (const cmd of ['cp a "$P"', "cp a `cat f`", "cp a ~-/x", "cp a .r*/x", "cp a src/?.ts", "cp a src/[ab].ts", "cp a {a,b}/x", "cat .mcp.json", "git log"]) {
        if (!denied(run(hook, root, bash(cmd, root)))) wrong.push([kind, cmd]);
      }
    }
    expect(wrong).toEqual([]);
  });

  // AC11 (Solution 9): no fail-closed path echoes an error message or payload text.
  // MARK_STEM, not MARK: V8 JSON.parse messages may quote a truncated snippet of the input.
  const MARK_STEM = MARK.slice(0, 4);

  function runRaw(hook, root, input) {
    const r = spawnSync(process.execPath, [hook], {
      input,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: root,
        CURSOR_PROJECT_DIR: root,
        RKS_PROJECT_ID: "test-project",
        RKS_GUARDRAILS: "",
        RKS_CURSOR_NATIVE_HOOK: "",
      },
    });
    return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
  }

  // A whole hook copy whose hook-output.mjs passes the hook's load check but whose getProjectId throws,
  // so routeGitWrite (outside any try) throws into main().catch.
  function throwingCopy(throwSource) {
    const hook = hookCopy("whole");
    fs.writeFileSync(
      path.join(path.dirname(hook), "hook-output.mjs"),
      [
        "export function buildRedirectOutput(o) { return o; }",
        "export function denyWithRedirect() { process.exit(0); }",
        `export function getProjectId() { ${throwSource} }`,
      ].join("\n"),
    );
    return hook;
  }

  const failsClosed = (r) =>
    r.code === 2 && r.stdout === "" && r.stderr.includes("block-git-during-off-rail") && /fail-closed/i.test(r.stderr);

  it("AC11 a thrown error carrying the marker fails closed without echoing it", () => {
    const hook = throwingCopy(`throw new Error("${MARK}");`);
    const active = makeRoot();
    const r = runRaw(hook, active, JSON.stringify(bash("git commit -m x", active)));
    expect(failsClosed(r)).toBe(true);
    expect(`${r.stdout}${r.stderr}`).not.toContain(MARK_STEM);
    const inactive = makeRoot({ offRail: false });
    const i = runRaw(hook, inactive, JSON.stringify(bash("git commit -m x", inactive)));
    expect([i.code, i.stdout, i.stderr]).toEqual([0, "", ""]);
  });

  it("AC11 a malformed payload carrying the marker fails closed without echoing it", () => {
    const inputs = [
      `${MARK} is not JSON {`,
      `{"tool_name":"Bash","tool_input":{"command":"echo ${MARK}"`,
      `{"tool_name":"Bash"}${MARK}`,
    ];
    const active = makeRoot();
    const inactive = makeRoot({ offRail: false });
    const wrong = [];
    for (const input of inputs) {
      const r = runRaw(CANONICAL, active, input);
      if (!failsClosed(r) || `${r.stdout}${r.stderr}`.includes(MARK_STEM)) wrong.push(["active", input]);
      const i = runRaw(CANONICAL, inactive, input);
      if (!(i.code === 0 && i.stdout === "" && i.stderr === "")) wrong.push(["inactive", input]);
    }
    expect(wrong).toEqual([]);
  });

  it("AC11 a constructor name outside the allowed pattern is printed as unknown", () => {
    const active = makeRoot();
    for (const name of [`${MARK}_Err`, "A".repeat(65)]) {
      const hook = throwingCopy(`class ${name} extends Error {} throw new ${name}("fixed");`);
      const r = runRaw(hook, active, JSON.stringify(bash("git commit -m x", active)));
      expect(failsClosed(r), name).toBe(true);
      expect(r.stderr, name).toContain("unknown");
      expect(r.stderr, name).not.toContain(name);
      expect(r.stderr, name).not.toContain(MARK_STEM);
    }
    const control = throwingCopy(`class Zqxvalidname extends Error {} throw new Zqxvalidname("fixed");`);
    const c = runRaw(control, active, JSON.stringify(bash("git commit -m x", active)));
    expect(failsClosed(c)).toBe(true);
    expect(c.stderr).toContain("Zqxvalidname");
    expect(c.stderr).not.toContain("unknown");
  });

  it("AC11 the fail-closed call sites carry no error message and the static payload text is unchanged", () => {
    const src = fs.readFileSync(CANONICAL, "utf8");
    expect(src).toContain('  if (hookData === null || typeof hookData !== "object") failClosedOnError("the hook payload is not a JSON object.");');
    const calls = src.split("\n").filter((l) => l.includes("failClosedOnError("));
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.filter((l) => l.includes(".message") || l.includes("?? err}"))).toEqual([]);
  });

  // AC12 to AC17, folded in from backlog.fix.offrail-bash-deny-no-session-route.
  const NO_SESSION = "offrail_bash_no_session";

  it("AC12 with hooks.bak and no scope file every command is denied with offrail_bash_no_session", () => {
    const root = makeRoot({ scope: false });
    const wrong = ["node -v", "npx vitest run", ...AC1]
      .map((cmd) => [cmd, run(CANONICAL, root, bash(cmd, root))])
      .filter(([, r]) => allowed(r) || !(r.decision === "deny" && r.reason.includes(NO_SESSION) && !r.reason.includes(TOKEN)))
      .map(([cmd]) => cmd);
    expect(wrong).toEqual([]);
  });

  it("AC13 a symlinked, unparseable, empty or allowedFiles-less scope file counts as no session", () => {
    const layouts = {
      symlink: (root) => {
        const real = path.join(root, "real-scope.json");
        fs.writeFileSync(real, JSON.stringify(SCOPE));
        fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
        fs.symlinkSync(real, path.join(root, ".rks", "active-scope.json"));
      },
      invalidJson: (root) => {
        fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
        fs.writeFileSync(path.join(root, ".rks", "active-scope.json"), "{not json");
      },
      emptyAllowedFiles: (root) => writeScope(root, { ...SCOPE, allowedFiles: [] }),
      missingAllowedFiles: (root) => writeScope(root, { tier: "build-only", writeMode: "scoped" }),
    };
    const wrong = [];
    for (const [name, setup] of Object.entries(layouts)) {
      const root = makeRoot({ scope: false });
      setup(root);
      for (const cmd of ["ls", "node -v", "npx vitest run"]) {
        const r = run(CANONICAL, root, bash(cmd, root));
        if (allowed(r) || !(r.decision === "deny" && r.reason.includes(NO_SESSION))) wrong.push([name, cmd]);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("AC14 with hooks.bak and a valid scope file the deny is offrail_bash_undeclared", () => {
    const root = makeRoot();
    const wrong = ["ls", "node -v", "npx vitest run"]
      .map((cmd) => [cmd, run(CANONICAL, root, bash(cmd, root))])
      .filter(([, r]) => !(r.decision === "deny" && r.reason.includes(TOKEN) && !r.reason.includes(NO_SESSION)))
      .map(([cmd]) => cmd);
    expect(wrong).toEqual([]);
  });

  it("AC15 the no-session text says nothing ran, names the unowned hooks.bak and the routes, and gives no run-it-in-Bash advice", () => {
    const root = makeRoot({ scope: false });
    const r = run(CANONICAL, root, bash("ls", root));
    const text = `${r.reason}\n${r.context}`;
    expect(text).toContain(NO_SESSION);
    expect(text).toMatch(/nothing was run/i);
    expect(text).toMatch(/no off-rail session owns/i);
    expect(text).toContain("rks_offrail_run would refuse");
    const missing = ["rks_governor_init", "orphanGuardrails", "rks_guardrails_off"].filter((s) => !text.includes(s));
    expect(missing).toEqual([]);
    const bad = [/run (it|the command|this command) directly/i, /\bin Bash\b/i, /ask the user to run/i, /in your terminal/i, /disable (the )?hooks/i]
      .filter((re) => re.test(text))
      .map(String);
    expect(bad).toEqual([]);
  });

  it("AC16 git write routing and the looking-form refusal are unchanged with and without a session scope", () => {
    const rows = [
      ["git commit -m x", /agent: mcp__rks__rks_guardrails_on/, "context"],
      ["git push", /agent: mcp__rks__rks_guardrails_on/, "context"],
      ["git reset --hard", /agent: mcp__rks__rks_guardrails_abort/, "context"],
      ["git checkout -- .", /agent: mcp__rks__rks_guardrails_abort/, "context"],
      ["git stash list", /only looks/, "reason"],
      ["git apply --check p.diff", /only looks/, "reason"],
    ];
    const wrong = [];
    for (const scope of [true, false]) {
      const root = makeRoot({ scope });
      for (const [cmd, re, field] of rows) {
        const r = run(CANONICAL, root, bash(cmd, root));
        const text = `${r.reason}${r.context}`;
        if (r.decision !== "deny" || !re.test(r[field]) || text.includes(TOKEN) || text.includes(NO_SESSION)) wrong.push([scope, cmd]);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("AC17 with hooks.bak positively absent every command exits 0 with no output, scope file or not", () => {
    const wrong = [];
    for (const scope of [false, true]) {
      const root = makeRoot({ offRail: false, scope });
      for (const cmd of ["node -v", "npx vitest run", "git commit -m x", "git stash list", ...AC1]) {
        if (!allowed(run(CANONICAL, root, bash(cmd, root)))) wrong.push([scope, cmd]);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("Shell deny text and the header name CLAUDE_ENV_FILE as Claude Code's setup without attributing a Cursor Shell run to Claude Code", () => {
    const wrong = [];
    for (const [scope, token] of [[true, TOKEN], [false, NO_SESSION]]) {
      const root = makeRoot({ scope });
      const r = run(CANONICAL, root, shell("ls", root));
      const text = `${r.reason}\n${r.context}`;
      const ok = r.decision === "deny" && text.includes(token) && text.includes("CLAUDE_ENV_FILE")
        && text.includes("under Claude Code") && text.includes("Cursor Shell") && !text.includes("Claude Code runs");
      if (!ok) wrong.push(scope);
    }
    const src = fs.readFileSync(CANONICAL, "utf8");
    const header = src.slice(0, src.indexOf("\nimport "));
    if (!header.includes("Cursor Shell") || header.includes("Claude Code runs")) wrong.push("header");
    expect(wrong).toEqual([]);
  });
});
