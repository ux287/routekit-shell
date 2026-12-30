/**
 * backlog.fix.run-command-admits-only-exact-policy-argv
 *
 * classifyCommand admits only the exact argv an auto_execute entry names; every executing-tier entry must fit
 * the frozen verb grammar or be an exact interpreter and script-path pair; plan-tier trailing words must be
 * accepted by the verb's grammar; and the built-in destructive veto is hardened. spawnManaged is stubbed, so no
 * test in this file starts a real process, and no test reads this repo's own policy file.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { makeTempDir } from "../helpers/tmp.mjs";

vi.mock("../../scripts/lib/spawn-managed.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnManaged: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) };
});

import { spawnManaged } from "../../scripts/lib/spawn-managed.mjs";
import {
  classifyCommand,
  handleRunCommandStep,
  loadCommandPolicy,
  isRunnerEntry,
  builtinVetoFor,
  refusedPolicyEntries,
  entryShapeRefusal,
  VERB_GRAMMAR,
} from "../../packages/mcp-rks/src/exec/command-runner.mjs";
import { formatScriptsForPrompt } from "../../packages/mcp-rks/src/server/planner-prompts.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SHIPPED_NOTE = path.join(REPO_ROOT, "notes", "backlog.z_implemented.fix.run-command-allowlist-admits-arbitrary-code.md");
const TIMEOUT = 15_000;
const EXECUTING = ["auto_execute", "execute_with_plan_approval"];
const REASONS = ["requires_plan_approval", "shell_syntax_rejected", "requires_explicit_confirmation", "unknown_command"];

// The shape of this repo's run_command policy, as an inline literal: the checked-in policy file is never read.
const REPO_SHAPED = {
  auto_execute: ["git status", "git diff", "git log", "npm test", "npm run lint", "npm run build", "npm run typecheck", "npm run test:unit"],
  execute_with_plan_approval: ["git add", "git rm --cached", "git commit", "git checkout", "npm install"],
  require_explicit_confirmation: ["rm", "git reset --hard", "git push --force", "git push -f", "git branch -D", "git clean"],
};

const auto = (...entries) => ({ auto_execute: entries, execute_with_plan_approval: [], require_explicit_confirmation: [] });
const plan = (...entries) => ({ auto_execute: [], execute_with_plan_approval: entries, require_explicit_confirmation: [] });
const classifyAll = (cmds, policy) => cmds.map((c) => [c, classifyCommand(c, policy)]);
const expectAll = (cmds, value) => cmds.map((c) => [c, value]);

const CODE_RUNNING = [
  ["node --inspect", "node --inspect -e '1'"],
  ["python -m", "python -m http.server"],
  ["perl -E", "perl -E 'print 1'"],
  ["php -R", "php -R 'echo 1'"],
  ["env FOO=1", "env FOO=1 node -e '1'"],
  ["sudo -n", "sudo -n id"],
  ["time", "time node -e '1'"],
  ["xargs -0", "xargs -0 node"],
  ["npx --yes", "npx --yes cowsay"],
  ["npm exec --", "npm exec -- cowsay"],
  ["git --no-pager", "git --no-pager log"],
  ["git -C .", "git -C . status"],
  ["git -c core.pager=cat", "git -c core.pager=cat log"],
];

const NPM_INSTALL_FORMS = [
  "npm install --script-shell=/bin/sh",
  "npm install --script-shell /bin/sh",
  "npm install --prefix /tmp/other",
  "npm install --userconfig=/tmp/rc",
  "npm install --node-options=--require=/tmp/x.js",
  "npm install -- x",
  "npm install ./vendor-pkg",
];

const GIT_COMMIT_FORMS = [
  "git commit -m msg --no-verify",
  "git commit -n -m msg",
  "git commit -S -m msg",
  "git commit -e -m msg",
  "git commit -c HEAD",
  "git commit -F /tmp/m",
  "git commit --template=/tmp/t",
];

const GIT_ADD_FORMS = ["git add -p", "git add -e", "git add --pathspec-from-file=/tmp/list", "git add --pathspec-from-file /tmp/list"];

const ABBREVIATED = ["git push --forc x", "git push --del x", "git checkout --forc main", "git reset --har"];

const NPM_TRAILING = [
  "npm test --script-shell=/bin/sh",
  "npm test --node-options=--require=./x.js",
  "npm run test:unit --prefix /tmp/x",
  "npm run test:unit -- --config evil.mjs",
  "npm run test:unit -- --setupFiles x.js",
  "npm run test:unit -- --globalSetup x.js",
  "npm run test:unit -- --reporter ./r.mjs",
];

const DEFAULT_TRAILING = [
  "npm run build --script-shell=/tmp/x",
  "npm test --prefix /tmp/other",
  "npm test -- --config evil.mjs",
  "git diff --output=/tmp/f",
  "git diff --ext-diff",
];

let root;
let defaults;
let errSpy;

const run = (command, policy, planApproved = true) =>
  handleRunCommandStep(command, { projectRoot: root, planApproved, timeout: TIMEOUT, policy });

async function outcomesOf(cmds, policy) {
  const out = [];
  for (const cmd of cmds) {
    const r = await run(cmd, policy);
    out.push([cmd, r.classification, r.executed === true]);
  }
  return out;
}

beforeEach(() => {
  spawnManaged.mockClear();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  root = makeTempDir("run-command-exact-argv");
  // A fresh temp dir holds no policy file, so this is the built-in default policy.
  defaults = loadCommandPolicy(root);
});

afterEach(() => {
  errSpy.mockRestore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("entry shape", () => {
  it("refusedPolicyEntries lists each entry the verb grammar does not accept as entry_shape and keeps runner_entry for runner entries", () => {
    const policy = {
      auto_execute: ["git status", "node write-marker.mjs", "env FOO=1", "git -C .", "node"],
      execute_with_plan_approval: ["npm install", "python -m", "npm run test:unit"],
      require_explicit_confirmation: [],
    };
    expect(refusedPolicyEntries(policy)).toEqual([
      { tier: "auto_execute", entry: "env FOO=1", reason: "entry_shape" },
      { tier: "auto_execute", entry: "git -C .", reason: "entry_shape" },
      { tier: "auto_execute", entry: "node", reason: "runner_entry" },
      { tier: "execute_with_plan_approval", entry: "python -m", reason: "entry_shape" },
    ]);
    expect(["git status", "node write-marker.mjs", "npm run test:unit", "time"].map((e) => entryShapeRefusal(e))).toEqual([null, null, null, "entry_shape"]);
    expect(Object.isFrozen(VERB_GRAMMAR)).toBe(true);
  });

  it("never executes a command that extends a listed shape the verb grammar does not accept", async () => {
    const policy = auto(...CODE_RUNNING.map(([entry]) => entry));
    const outcomes = [];
    for (const [, cmd] of CODE_RUNNING) {
      const r = await run(cmd, policy);
      outcomes.push([cmd, classifyCommand(cmd, policy), r.executed === true]);
    }
    expect(outcomes.filter(([, tier, executed]) => EXECUTING.includes(tier) || executed)).toEqual([]);
    const nonGit = outcomes.filter(([cmd]) => !cmd.startsWith("git "));
    expect(nonGit.map(([cmd, tier]) => [cmd, tier])).toEqual(expectAll(nonGit.map(([cmd]) => cmd), "unknown"));
    expect(nonGit).toHaveLength(10);
    const gitGlobal = outcomes.filter(([cmd]) => cmd.startsWith("git "));
    expect(gitGlobal.map(([cmd, tier]) => [cmd, tier])).toEqual(expectAll(gitGlobal.map(([cmd]) => cmd), "require_explicit_confirmation"));
    expect(gitGlobal).toHaveLength(3);
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("an exact interpreter and script-path entry admits exactly that argv and nothing longer", () => {
    const policy = auto("node write-marker.mjs", "node regen.mjs");
    expect(classifyAll(["node write-marker.mjs", "node regen.mjs", "node write-marker.mjs --extra", "node regen.mjs out.txt"], policy)).toEqual([
      ["node write-marker.mjs", "auto_execute"],
      ["node regen.mjs", "auto_execute"],
      ["node write-marker.mjs --extra", "unknown"],
      ["node regen.mjs out.txt", "unknown"],
    ]);
  });
});

describe("plan-tier argument shape", () => {
  it("npm install named-only and non-registry forms classify unknown and are not executed", async () => {
    const policy = plan("npm install");
    expect(await outcomesOf(NPM_INSTALL_FORMS, policy)).toEqual(NPM_INSTALL_FORMS.map((c) => [c, "unknown", false]));
    expect(classifyCommand("npm install left-pad", policy)).toBe("execute_with_plan_approval");
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("git commit named-only forms classify unknown and -m msg is admitted", async () => {
    const policy = plan("git commit");
    expect(await outcomesOf(GIT_COMMIT_FORMS, policy)).toEqual(GIT_COMMIT_FORMS.map((c) => [c, "unknown", false]));
    expect(classifyCommand("git commit -m msg", policy)).toBe("execute_with_plan_approval");
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("git add named-only forms classify unknown and a literal path is admitted", async () => {
    const policy = plan("git add");
    expect(await outcomesOf(GIT_ADD_FORMS, policy)).toEqual(GIT_ADD_FORMS.map((c) => [c, "unknown", false]));
    expect(classifyCommand("git add src/a.mjs", policy)).toBe("execute_with_plan_approval");
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("git checkout ref -- path classifies unknown under git checkout in either executing tier", () => {
    const cmd = "git checkout a2eff46 -- packages/telemetry-dashboard/vite-plugin-telemetry-api.ts";
    const got = EXECUTING.map((tier) => [tier, classifyCommand(cmd, tier === "auto_execute" ? auto("git checkout") : plan("git checkout"))]);
    expect(got).toEqual([["auto_execute", "unknown"], ["execute_with_plan_approval", "unknown"]]);
    expect(classifyCommand("git checkout", plan("git checkout"))).toBe("execute_with_plan_approval");
  });

  it("git checkout ref switching executes only through an entry naming its exact argv", async () => {
    const bare = plan("git checkout");
    expect(await outcomesOf(["git checkout main", "git checkout -b feature"], bare)).toEqual([
      ["git checkout main", "unknown", false],
      ["git checkout -b feature", "unknown", false],
    ]);
    expect(classifyCommand("git checkout", bare)).toBe("execute_with_plan_approval");
    expect(classifyCommand("git checkout main", auto("git checkout"))).toBe("unknown");
    const exact = plan("git checkout main");
    expect(classifyAll(["git checkout main", "git checkout other", "git checkout main extra"], exact)).toEqual([
      ["git checkout main", "execute_with_plan_approval"],
      ["git checkout other", "unknown"],
      ["git checkout main extra", "unknown"],
    ]);
    expect(classifyCommand("git checkout main", auto("git checkout main"))).toBe("auto_execute");
    expect(entryShapeRefusal("git checkout main")).toBeNull();
    expect(classifyCommand("git checkout -f main", plan("git checkout -f main"))).toBe("require_explicit_confirmation");
    expect(VERB_GRAMMAR["git checkout"].operand).toBe("ref");
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("a named-only form executes only through an entry naming its exact argv", () => {
    const pkg = plan("npm install ./vendor-pkg");
    const commit = plan("git commit --no-verify -m msg");
    expect([
      classifyCommand("npm install ./vendor-pkg", pkg),
      classifyCommand("npm install ./vendor-pkg --offline", pkg),
      classifyCommand("npm install ./other-pkg", pkg),
      classifyCommand("git commit --no-verify -m msg", commit),
      classifyCommand("git commit --no-verify -m other", commit),
    ]).toEqual(["execute_with_plan_approval", "unknown", "unknown", "execute_with_plan_approval", "unknown"]);
  });

  it("git diff --output and unknown or abbreviated options on a grammar verb classify unknown", () => {
    expect(classifyCommand("git diff --output=x", REPO_SHAPED)).toBe("unknown");
    const policy = plan("git diff", "git status", "git add", "git commit", "npm install", "git rm --cached");
    const bad = [
      "git diff --output=x",
      "git diff --sta",
      "git status --shor",
      "git add --verbos src/a.mjs",
      "git commit --amen -m msg",
      "npm install --sav left-pad",
      "git rm --cached --forc a.txt",
    ];
    expect(classifyAll(bad, policy)).toEqual(expectAll(bad, "unknown"));
    expect([classifyCommand("git diff --stat", policy), classifyCommand("git status --short", policy)]).toEqual([
      "execute_with_plan_approval",
      "execute_with_plan_approval",
    ]);
  });

  it("trailing words after an auto_execute entry reach the plan tier only through a grammar-accepted lead match", () => {
    const both = { auto_execute: ["git add"], execute_with_plan_approval: ["git add"], require_explicit_confirmation: [] };
    expect([
      classifyCommand("git add src/a.mjs", both),
      classifyCommand("git add -p", both),
      classifyCommand("git add src/a.mjs", auto("git add")),
    ]).toEqual(["execute_with_plan_approval", "unknown", "unknown"]);
  });
});

describe("destructive veto", () => {
  it("an explicitly named entry never overrides the built-in veto or a runner-entry refusal", () => {
    expect([
      classifyCommand("git checkout --force main", auto("git checkout --force main")),
      classifyCommand("node -e '0'", auto("node -e '0'")),
      classifyCommand("node", auto("node")),
    ]).toEqual(["require_explicit_confirmation", "unknown", "unknown"]);
  });

  it("abbreviated destructive long options are vetoed under any policy", () => {
    const policies = [auto("git push", "git checkout", "git reset"), defaults, {}];
    const got = policies.flatMap((p) => ABBREVIATED.map((c) => classifyCommand(c, p)));
    expect(got).toEqual(policies.flatMap(() => ABBREVIATED.map(() => "require_explicit_confirmation")));
    expect(ABBREVIATED.map((c) => builtinVetoFor(c)?.match)).toEqual(["--force", "--delete", "--force", "--hard"]);
  });

  it("git push refspecs after -- are vetoed under any policy", () => {
    const cmds = ["git push -- origin +main", "git push -- origin :main"];
    const policies = [auto("git push"), defaults, {}];
    expect(policies.flatMap((p) => cmds.map((c) => classifyCommand(c, p)))).toEqual(
      policies.flatMap(() => cmds.map(() => "require_explicit_confirmation")),
    );
    expect(builtinVetoFor("git push -- origin main")).toBeNull();
  });

  it("git global options and path-qualified git or rm leads never execute under any policy", async () => {
    const cmds = ["git -c x=y branch -D b", "/usr/bin/git branch -D b", "/bin/rm -rf x"];
    const policies = [auto(...cmds), defaults, {}];
    const tiers = policies.flatMap((p) => cmds.map((c) => classifyCommand(c, p)));
    expect(tiers.filter((t) => EXECUTING.includes(t))).toEqual([]);
    const ran = [];
    for (const cmd of cmds) ran.push((await run(cmd, auto(...cmds))).executed === true);
    expect(ran).toEqual([false, false, false]);
    expect(cmds.map((c) => builtinVetoFor(c) !== null)).toEqual([true, true, true]);
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("builtinVetoFor and isRunnerEntry stay exported and rm -rf build stays vetoed", () => {
    expect([typeof builtinVetoFor, typeof isRunnerEntry]).toEqual(["function", "function"]);
    expect(builtinVetoFor("rm -rf build")).toEqual({ verb: "rm", match: "*" });
    expect(builtinVetoFor("git status")).toBeNull();
    expect(isRunnerEntry("node")).toBe(true);
    expect([
      classifyCommand("rm -rf build", defaults),
      classifyCommand("rm -rf build", { ...defaults, require_explicit_confirmation: [] }),
    ]).toEqual(["require_explicit_confirmation", "require_explicit_confirmation"]);
  });
});

describe("auto_execute exact argv", () => {
  it("npm and vitest trailing forms classify unknown while the bare repo-shaped entries stay auto_execute", async () => {
    expect(await outcomesOf(NPM_TRAILING, REPO_SHAPED)).toEqual(NPM_TRAILING.map((c) => [c, "unknown", false]));
    expect([classifyCommand("npm test", REPO_SHAPED), classifyCommand("npm run test:unit", REPO_SHAPED)]).toEqual(["auto_execute", "auto_execute"]);
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("auto_execute admits only an exact argv match and never through a runner entry", () => {
    expect(classifyAll(["git status", "git status --short", "node", "node x.mjs"], auto("git status", "node"))).toEqual([
      ["git status", "auto_execute"],
      ["git status --short", "unknown"],
      ["node", "unknown"],
      ["node x.mjs", "unknown"],
    ]);
  });

  it("default-policy trailing forms are not auto_execute and handleRunCommandStep does not execute them", async () => {
    const outcomes = [];
    for (const cmd of DEFAULT_TRAILING) {
      const r = await run(cmd, defaults);
      outcomes.push([cmd, r.classification, r.executed === true, r.skipped === true]);
    }
    expect(outcomes.filter(([, tier, executed, skipped]) => tier === "auto_execute" || executed || !skipped)).toEqual([]);
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("the default-policy exact entries still classify auto_execute", () => {
    const exact = ["npm test", "npm run build", "npm run lint", "git status", "git diff"];
    expect(classifyAll(exact, defaults)).toEqual(expectAll(exact, "auto_execute"));
  });
});

describe("classifier hygiene and precedence", () => {
  it("a string-valued tier admits nothing and does not throw", () => {
    const stringy = { auto_execute: "git status", execute_with_plan_approval: "git add", require_explicit_confirmation: "rm" };
    const cmds = ["git status", "git add a.txt", "g", "s"];
    expect(() => classifyCommand("git status", stringy)).not.toThrow();
    expect(classifyAll(cmds, stringy)).toEqual(expectAll(cmds, "unknown"));
    expect(classifyCommand("g", { auto_execute: "g" })).toBe("unknown");
  });

  it("handleRunCommandStep emits only the four existing skip reasons", async () => {
    const policy = { auto_execute: ["git status", "env FOO=1"], execute_with_plan_approval: ["git add"], require_explicit_confirmation: [] };
    const corpus = ["git status --short", "env FOO=1 node -e '1'", "git add .", "git status; ls", "git push --forc x", "git -C . status"];
    const seen = [];
    for (const cmd of corpus) {
      const r = await run(cmd, policy, false);
      seen.push([cmd, r.skipped === true, r.reason]);
    }
    expect(seen.filter(([, skipped, reason]) => !skipped || !REASONS.includes(reason))).toEqual([]);
    expect([...new Set(seen.map(([, , reason]) => reason))].sort()).toEqual([...REASONS].sort());
    expect(spawnManaged).not.toHaveBeenCalled();
  });

  it("precedence is shell syntax, built-in veto, confirmation, auto_execute, plan approval, unknown", () => {
    const both = { auto_execute: ["git add"], execute_with_plan_approval: ["git add"], require_explicit_confirmation: [] };
    expect([
      classifyCommand("rm -rf build; ls", auto("rm")),
      classifyCommand("git checkout --force main", auto("git checkout --force main")),
      classifyCommand("git status", { auto_execute: ["git status"], execute_with_plan_approval: [], require_explicit_confirmation: ["git status"] }),
      classifyCommand("git add", both),
      classifyCommand("git add a.txt", both),
      classifyCommand("frobnicate", both),
    ]).toEqual([
      "shell_syntax_rejected",
      "require_explicit_confirmation",
      "require_explicit_confirmation",
      "auto_execute",
      "execute_with_plan_approval",
      "unknown",
    ]);
  });
});

describe("operator-facing text", () => {
  it("the shipped story's Not code execution sentence is corrected and names this story", () => {
    const text = fs.readFileSync(SHIPPED_NOTE, "utf8");
    expect(text).not.toContain("Not code execution; not addressed here.");
    expect(text).toContain("backlog.fix.run-command-admits-only-exact-policy-argv");
  });

  it("the unknown_command hint says auto_execute admits only the exact command and names an entry-shape refusal", async () => {
    const trailing = await run("git status --short", defaults);
    expect(trailing.reason).toBe("unknown_command");
    expect(String(trailing.hint)).toContain("auto_execute entries admit only the exact command listed");
    const shaped = await run("env FOO=1 node -e '1'", auto("env FOO=1"));
    expect(shaped.refusedEntry).toEqual({ tier: "auto_execute", entry: "env FOO=1", reason: "entry_shape" });
    expect(String(shaped.hint)).toContain("verb grammar");
    expect(String(shaped.hint)).not.toMatch(/refused as a bare interpreter or script-runner entry/);
  });

  it("the formatScriptsForPrompt directive tells the planner to emit npm run name with no extra arguments", () => {
    const text = formatScriptsForPrompt({ build: "vite build" }, null).join("\n");
    expect(text).toContain("npm run <name>");
    expect(text).toContain("no extra arguments");
  });
});
