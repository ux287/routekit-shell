/**
 * backlog.feat.offrail-command-rail: shared fixtures for the command-rail integration tests (not a test
 * file). Fixtures are real temp git repositories under os.tmpdir(). isolateEnv points the process HOME,
 * USERPROFILE and XDG_CONFIG_HOME at a new temp directory and sets GIT_CONFIG_NOSYSTEM for the test, so
 * neither the in-process rks_guardrails_off path nor any git it starts reads the user's real home or
 * config; every git call made here also passes that env explicitly, after the process.env spread, with a
 * timeout. Code fences and the Off-rail Commands heading are built from parts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, initGitRepo, writeFile } from "../helpers/tmp.mjs";
import { approvedEditBlocks } from "../helpers/approved-edit-block.mjs";
import { guardrailsOff } from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";

export const TEST_TIMEOUT = 240_000;
export const STORY_ID = "backlog.feat.command-rail-fixture";
export const IN_SCOPE = "packages/app/src/example.mjs";
export const SCOPE_FILE = ".rks/active-scope.json";
export const LOG_FILE = ".rks/guardrails-off-sessions.jsonl";
export const HOOKS_DIR = ".routekit/hooks";
export const HOOKS_BAK = ".routekit/hooks.bak";
export const FENCE = "`".repeat(3);
export const COMMANDS_HEADING_TEXT = ["##", "Off-rail", "Commands"].join(" ");
export const AC1_TEST_FILES = Object.freeze(["tests/unit/a.test.mjs", "tests/integration/b.test.mjs"]);
export const OK_SCRIPT = "scripts/ok.mjs";
export const DECLARED = Object.freeze({ id: "print", source: "story", argv: Object.freeze(["node", OK_SCRIPT]) });
export const NOTHING_OPENED = Object.freeze({ hooks: true, hooksBak: false, scope: false, sessions: 0 });

const ISOLATED_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_NOSYSTEM"];
const made = [];

/** A new directory under os.tmpdir() (real path), removed by cleanupFixtures. */
export function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)));
  made.push(dir);
  return dir;
}

/** Point HOME, USERPROFILE and XDG_CONFIG_HOME at a temp directory; returns the restore function. */
export function isolateEnv() {
  const saved = Object.fromEntries(ISOLATED_KEYS.map((k) => [k, process.env[k]]));
  const home = tempDir("offrail-command-rail-home");
  fs.mkdirSync(path.join(home, ".config"), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  return () => {
    for (const k of ISOLATED_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

export function cleanupFixtures() {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

function gitEnv() {
  const home = process.env.HOME ?? "";
  if (!home.startsWith(fs.realpathSync(os.tmpdir()) + path.sep)) throw new Error("isolateEnv() must run before a fixture git call");
  return { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1" };
}

export function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 30_000, env: gitEnv() });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** The Off-rail Commands section of a story body, as lines; raw replaces the JSON text. */
export function commandsSection(entries, raw = null) {
  return [COMMANDS_HEADING_TEXT, "", `${FENCE}json`, raw ?? JSON.stringify(entries, null, 2), FENCE, ""];
}

export function storyNote({ testFiles = [...AC1_TEST_FILES], extraBody = [] } = {}) {
  const front = ["---", `id: "${STORY_ID}"`, 'phase: "arch-approved"', "targetFiles:", `  - path: "${IN_SCOPE}"`, '    op: "edit"'];
  if (testFiles.length > 0) front.push("testFiles:", ...testFiles.map((p) => `  - ${JSON.stringify(p)}`));
  front.push("---");
  return [
    ...front, "", "## Problem", "", "Fixture story for the off-rail command rail.", "",
    approvedEditBlocks([{ path: IN_SCOPE, base: "original\n", written: "changed\n" }]),
    ...extraBody,
  ].join("\n");
}

/** A project with a hook tree, an ARCH-approved story and a baseline commit, under os.tmpdir(). */
export function makeProject({ testFiles = [...AC1_TEST_FILES], extraBody = [], vitest = true, mockConfig = true, packageScripts = null, files = {} } = {}) {
  const dir = fs.realpathSync(makeTempDir("offrail-command-rail"));
  made.push(dir);
  const put = (rel, body) => writeFile(path.join(dir, rel), body);
  put(".gitignore", ".rks/\n.routekit/hooks.bak/\n");
  put(".routekit/hooks/write/w.mjs", "export default {};\n");
  put(".routekit/hooks/read/r.mjs", "export default {};\n");
  put(".routekit/hooks/system/s.mjs", "export default {};\n");
  put(".routekit/hooks-manifest.json", JSON.stringify({
    hooks: [{ name: "w", tier: "write" }, { name: "r", tier: "read" }, { name: "s", tier: "system" }],
  }));
  put(IN_SCOPE, "original\n");
  put("README.md", "fixture\n");
  put(OK_SCRIPT, "export {};\n");
  if (vitest) put("node_modules/vitest/vitest.mjs", "export {};\n");
  if (mockConfig) put("vitest.config.mock.mjs", "export default {};\n");
  if (packageScripts) put("package.json", `${JSON.stringify({ name: "fixture", private: true, scripts: packageScripts }, null, 2)}\n`);
  for (const [rel, body] of Object.entries(files)) put(rel, body);
  put(`notes/${STORY_ID}.md`, storyNote({ testFiles, extraBody }));
  initGitRepo(dir, { branch: "staging" });
  git(dir, ["config", "user.email", "fixture@example.com"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "core.hooksPath", ".git/hooks"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  return dir;
}

/** A temp project root with no git, for runScopedCommand called directly. */
export function makePlainRoot() {
  const root = tempDir("offrail-command-rail-root");
  const put = (rel, body) => writeFile(path.join(root, rel), body);
  put("node_modules/vitest/vitest.mjs", "export {};\n");
  put("vitest.config.mock.mjs", "export default {};\n");
  put(OK_SCRIPT, "export {};\n");
  return root;
}

export const openSession = (dir) => guardrailsOff(dir, "t", "all", STORY_ID, "test-project");

export const ownerLease = () => ({ status: "held", holderKey: "fixture-holder", store: "disk", offRail: true });

export const readJson = (dir, rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));

export function logEntries(dir) {
  const file = path.join(dir, LOG_FILE);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** What a refused rks_guardrails_off must leave: hooks in place, no hooks.bak, no scope file, no session. */
export function openedState(dir) {
  return {
    hooks: fs.existsSync(path.join(dir, HOOKS_DIR)),
    hooksBak: fs.existsSync(path.join(dir, HOOKS_BAK)),
    scope: fs.existsSync(path.join(dir, SCOPE_FILE)),
    sessions: logEntries(dir).length,
  };
}

/** An absolute outputPath inside a new scratchpad directory under os.tmpdir(), outside every fixture. */
export function scratchOut(name = "out.txt") {
  const scratch = path.join(tempDir("offrail-command-rail-out"), "scratchpad");
  fs.mkdirSync(scratch);
  return path.join(scratch, name);
}

/** An injected spawn that records every call and answers with answer(callIndex). */
export function recordingSpawn(answer = () => ({ status: 0, signal: null })) {
  const calls = [];
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args: [...args], opts: { ...opts } });
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), ...answer(calls.length - 1) };
  };
  return { spawn, calls };
}

export function caught(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

/** Every path under dir except .git, sorted. */
export function listTree(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((p) => p !== ".git" && !p.startsWith(`.git${path.sep}`)).sort();
}
