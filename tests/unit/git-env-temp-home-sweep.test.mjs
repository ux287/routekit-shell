import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Static source sweep for backlog.fix.test-module-git-env-temp-home-sweep.
// This file only reads source text. It spawns no git or node process, so it needs no
// temp HOME and no subprocess timeout guard. Every per-file check collects offenders
// inside its loop and asserts once after the loop.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const TARGETS = [
  "tests/integration/delivery-scope-guard-no-mutation.test.mjs",
  "tests/integration/exec-end-phase-note-committed.test.mjs",
  "tests/integration/git-commit-split-tracked-paths.test.mjs",
  "tests/integration/git-workflow.exec-commit-staging.test.mjs",
  "tests/integration/guardrails-on-syncs-hooks.test.mjs",
  "tests/integration/off-rail-post-restore-change-count.test.mjs",
  "tests/integration/off-rail-ship-enforcement-gate.test.mjs",
  "tests/integration/off-rail-ship-failure-honest-report.test.mjs",
  "tests/integration/ship-non-github-remote-local-merge.test.mjs",
  "tests/integration/ship-staging-tracked-under-ignored-dir.test.mjs",
  "tests/integration/story-ship-mark-implemented-pushed.test.mjs",
  "tests/integration/story-ship-on-working-branch.test.mjs",
  "tests/integration/story-ship-resume-chain.test.mjs",
  "tests/integration/story-ship-review-block-ordering.test.mjs",
  "tests/integration/landing-gate-ship-path.test.mjs",
  "tests/integration/landing-refusal-hints.test.mjs",
  "tests/unit/guardrails-audit.spec.mjs",
  "tests/unit/guardrails-abort.spec.mjs",
  "tests/unit/guardrails-on-hook-sync-ordering.test.mjs",
  "tests/unit/guardrails-zero-change-no-false-ship.test.mjs",
];

const EXEMPLAR = "tests/unit/cursor-hooks-render-gate-inputs.test.mjs";
const IDENTITY_KEYS = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const MKDTEMP_UNDER_TMPDIR = String.raw`(?:fs\.)?mkdtempSync\(\s*(?:path\.)?join\(\s*(?:os\.)?tmpdir\(\)`;

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Names of column-0 module-scope object constants whose literal spreads process.env.
function loadTimeEnvSnapshots(src) {
  const lines = src.split("\n");
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/.exec(lines[i]);
    if (!m) continue;
    let end = i;
    if (!/\}\s*;?\s*(?:\/\/.*)?$/.test(lines[i])) {
      while (end + 1 < lines.length && !/^\}/.test(lines[end])) end++;
    }
    if (lines.slice(i, end + 1).join("\n").includes("...process.env")) found.push(m[1]);
  }
  return found;
}

// process.env.HOME is assigned a mkdtempSync dir under os.tmpdir(), directly or via a variable.
function setsTempHome(src) {
  if (new RegExp(String.raw`process\.env\.HOME\s*=\s*` + MKDTEMP_UNDER_TMPDIR).test(src)) return true;
  const idents = [...src.matchAll(/process\.env\.HOME\s*=\s*([A-Za-z_$][\w$]*)\s*;/g)].map((m) => m[1]);
  return idents.some((id) => new RegExp(String.raw`\b` + escapeRe(id) + String.raw`\s*=\s*` + MKDTEMP_UNDER_TMPDIR).test(src));
}

// The original HOME is saved into a variable, restored from it, and deleted when it was unset.
function restoresHome(src) {
  if (!/delete\s+process\.env\.HOME\b/.test(src)) return false;
  const saved = [...src.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*process\.env\.HOME\s*;/g)].map((m) => m[1]);
  return saved.some((id) => new RegExp(String.raw`process\.env\.HOME\s*=\s*` + escapeRe(id) + String.raw`\s*;`).test(src));
}

function removesTempDirs(src) {
  return /rmSync\([^\n]*recursive:\s*true/.test(src);
}

describe("git-env temp HOME sweep", () => {
  it("detector flags load-time process.env snapshot constants and accepts spawn-time env forms", () => {
    const multiLine = 'const GIT_ENV = {\n  ...process.env,\n  GIT_AUTHOR_NAME: "t",\n};\n';
    const singleLine = "const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't' };\n";
    const spawnTimeFn = "const gitEnv = () => ({\n  ...process.env,\n  GIT_AUTHOR_NAME: 't',\n});\n";
    const inFunction = "function f() {\n  const env = { ...process.env };\n  return env;\n}\n";
    const identityOnly = 'const GIT_ID_ENV = {\n  GIT_AUTHOR_NAME: "t",\n};\nfunction g() {\n  return { ...process.env, ...GIT_ID_ENV };\n}\n';
    const good = 'const home = fs.mkdtempSync(path.join(os.tmpdir(), "h-"));\nsaved = process.env.HOME;\nprocess.env.HOME = home;\nif (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;\n';
    const realHome = "process.env.HOME = os.homedir();\n";
    expect(loadTimeEnvSnapshots(multiLine)).toEqual(["GIT_ENV"]);
    expect(loadTimeEnvSnapshots(singleLine)).toEqual(["GIT_ENV"]);
    expect(loadTimeEnvSnapshots(spawnTimeFn)).toEqual([]);
    expect(loadTimeEnvSnapshots(inFunction)).toEqual([]);
    expect(loadTimeEnvSnapshots(identityOnly)).toEqual([]);
    expect(setsTempHome(good)).toBe(true);
    expect(restoresHome(good)).toBe(true);
    expect(setsTempHome(realHome)).toBe(false);
    expect(restoresHome(realHome)).toBe(false);
  });

  it("exemplar cursor-hooks-render-gate-inputs passes every sweep check", () => {
    const src = read(EXEMPLAR);
    expect(loadTimeEnvSnapshots(src)).toEqual([]);
    expect(setsTempHome(src)).toBe(true);
    expect(restoresHome(src)).toBe(true);
    expect(IDENTITY_KEYS.filter((k) => !src.includes(k))).toEqual([]);
    expect(removesTempDirs(src)).toBe(true);
  });

  it("no target file has a module-scope constant that spreads process.env", () => {
    expect(new Set(TARGETS).size).toBe(20);
    const offenders = [];
    for (const rel of TARGETS) {
      for (const name of loadTimeEnvSnapshots(read(rel))) offenders.push(`${rel}: ${name}`);
    }
    expect(offenders).toEqual([]);
  });

  it("every target file sets process.env.HOME to a mkdtempSync directory under os.tmpdir()", () => {
    const offenders = [];
    for (const rel of TARGETS) {
      if (!setsTempHome(read(rel))) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it("every target file restores process.env.HOME and deletes it when it was unset", () => {
    const offenders = [];
    for (const rel of TARGETS) {
      if (!restoresHome(read(rel))) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it("every target file still passes the four git identity variables", () => {
    const offenders = [];
    for (const rel of TARGETS) {
      const src = read(rel);
      for (const key of IDENTITY_KEYS) {
        if (!src.includes(key)) offenders.push(`${rel}: ${key}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("every target file removes its temp directories with a recursive rmSync", () => {
    const offenders = [];
    for (const rel of TARGETS) {
      if (!removesTempDirs(read(rel))) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
