// CREATE FILE: tests/unit/bootstrap-child-scripts-ungoverned-verbs.test.mjs
/**
 * backlog.fix.bootstrap-child-scripts-ungoverned-verbs
 *
 * Behaviour tests: ensurePackageScripts and ensureNotes (packages/cli/src/project/bootstrap.mjs)
 * and updatePackageJson (scripts/vendor-project.mjs) are called on a temporary project folder
 * under os.tmpdir(). AC3 scans every line of every source file under packages/cli/src/project.
 * No subprocess, no network, no real HOME. HOME, USERPROFILE and XDG_CONFIG_HOME point under
 * os.tmpdir() BEFORE the modules under test are loaded (dynamic import inside each test), because
 * bootstrap.mjs statically imports project/index.js, which calls os.homedir() at module scope.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROJECT_DIR = path.join(REPO_ROOT, "packages", "cli", "src", "project");
const BOOTSTRAP = path.join(PROJECT_DIR, "bootstrap.mjs");

const SHELL_BIN = "node tools/routekit-shell/packages/cli/bin/routekit.js";
const PROJECT_ID = "demo-child";

const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
let savedEnv;
let tmpRoot;
let projectRoot;
let shellRoot;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rks-child-scripts-"));
  const home = path.join(tmpRoot, "home");
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  projectRoot = path.join(tmpRoot, "project");
  // .rks in the temporary project root: backupBeforeWrite (backup-path.mjs) stops its upward walk
  // at the first folder holding .rks, so every backup stays inside the temporary folder.
  fs.mkdirSync(path.join(projectRoot, ".rks"), { recursive: true });
  // An empty shellRoot: ensureNotes copies <shellRoot>/templates/base/notes only when it exists.
  shellRoot = path.join(tmpRoot, "shell");
  fs.mkdirSync(shellRoot, { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writePkg(scripts) {
  fs.writeFileSync(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: PROJECT_ID, version: "1.0.0", scripts }, null, 2) + "\n",
  );
}

function readScripts() {
  return JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8")).scripts;
}

const EXISTING = {
  "rks:plan": "custom plan command",
  "rks:exec": "custom exec command",
  test: "vitest run",
};

// A refused plan or exec command: routekit plan, routekit.js plan, routekit exec or
// routekit.js exec, unless followed by --list or --help.
const REFUSED_COMMAND = /\broutekit(?:\.js)?\s+(?:plan|exec)\b(?!\s+--(?:list|help)\b)/gi;

function refusedCommands(text) {
  return [...String(text).matchAll(REFUSED_COMMAND)].map((m) => m[0]);
}

function listSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(?:mjs|cjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("ensurePackageScripts in bootstrap.mjs", () => {
  it("AC1 vendored call writes rks:verify and the three rks:rag scripts with their exact values and no rks:plan or rks:exec", async () => {
    const { ensurePackageScripts } = await import("../../packages/cli/src/project/bootstrap.mjs");
    ensurePackageScripts({ projectRoot, projectId: PROJECT_ID, vendored: true });
    const scripts = readScripts();
    expect(Object.keys(scripts)).toEqual(["rks:verify", "rks:rag:init", "rks:rag:embed", "rks:rag:query"]);
    expect(scripts).toEqual({
      "rks:verify": `${SHELL_BIN} project verify`,
      "rks:rag:init": `${SHELL_BIN} rag init ${PROJECT_ID}`,
      "rks:rag:embed": `${SHELL_BIN} rag embed ${PROJECT_ID}`,
      "rks:rag:query": `${SHELL_BIN} rag query ${PROJECT_ID}`,
    });
    expect(Object.keys(scripts)).not.toContain("rks:plan");
    expect(Object.keys(scripts)).not.toContain("rks:exec");
  });

  it("AC2 non-vendored call leaves existing scripts unchanged and adds no rks:plan or rks:exec", async () => {
    const { ensurePackageScripts } = await import("../../packages/cli/src/project/bootstrap.mjs");
    writePkg(EXISTING);
    ensurePackageScripts({ projectRoot, projectId: PROJECT_ID, vendored: false });
    expect(readScripts()).toEqual(EXISTING);

    // A run with no package.json adds no script at all, so no rks:plan and no rks:exec.
    fs.rmSync(path.join(projectRoot, "package.json"));
    ensurePackageScripts({ projectRoot, projectId: PROJECT_ID, vendored: false });
    const fresh = readScripts();
    expect(Object.keys(fresh)).not.toContain("rks:plan");
    expect(Object.keys(fresh)).not.toContain("rks:exec");
    expect(fresh).toEqual({});
  });
});

describe("refused-command scan of packages/cli/src/project", () => {
  it("AC3 no source line names routekit plan or routekit exec other than --list or --help", () => {
    // Controls for the pattern itself: it matches both refused forms and admits --list and --help.
    expect(refusedCommands("routekit plan demo \"Describe the change\"")).toHaveLength(1);
    expect(refusedCommands(`${SHELL_BIN} exec demo`)).toHaveLength(1);
    expect(refusedCommands("routekit plan --list")).toEqual([]);
    expect(refusedCommands("routekit plan --help")).toEqual([]);

    const files = listSourceFiles(PROJECT_DIR);
    expect(files).toContain(BOOTSTRAP);
    const offenders = [];
    let ragInitLines = 0;
    for (const file of files) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (line.includes("routekit rag init")) ragInitLines += 1;
        for (const hit of refusedCommands(line)) offenders.push(`${path.relative(REPO_ROOT, file)}:${i + 1} ${hit}`);
      });
    }
    // Positive control: the same scan sees the routekit rag init instruction that stays.
    expect(ragInitLines).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

describe("updatePackageJson in vendor-project.mjs", () => {
  it("AC4 writes only rks:rag:init with its current value and leaves existing rks:plan and rks:exec scripts unchanged", async () => {
    const { updatePackageJson } = await import("../../scripts/vendor-project.mjs");
    writePkg(EXISTING);
    await updatePackageJson(projectRoot);
    expect(readScripts()).toEqual({ ...EXISTING, "rks:rag:init": `${SHELL_BIN} rag init` });

    // A package.json without them gains only rks:rag:init: no rks:plan and no rks:exec.
    writePkg({ test: "vitest run" });
    await updatePackageJson(projectRoot);
    expect(readScripts()).toEqual({ test: "vitest run", "rks:rag:init": `${SHELL_BIN} rag init` });
  });
});

describe("ensureNotes in bootstrap.mjs", () => {
  it("AC5 attach-mode welcome.md names no refused plan or exec command and still names routekit rag init", async () => {
    const { ensureNotes } = await import("../../packages/cli/src/project/bootstrap.mjs");
    ensureNotes({
      projectRoot,
      projectId: PROJECT_ID,
      nowIso: "2026-01-01T00:00:00.000Z",
      stackTemplate: null,
      shellRoot,
      contentOnly: false,
    });
    const welcomePath = path.join(projectRoot, "notes", "welcome.md");
    expect(fs.existsSync(welcomePath)).toBe(true);
    const welcome = fs.readFileSync(welcomePath, "utf8");
    expect(welcome).toContain(`routekit rag init ${PROJECT_ID}`);
    expect(refusedCommands(welcome)).toEqual([]);
  });
});
