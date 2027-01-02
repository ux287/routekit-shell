/**
 * backlog.fix.classifier-parity-witnesses-tolerate-offrail-deployed-lag
 *
 * classifierCopyDrift (tests/helpers/classifier-copy-parity.mjs) is the one check both read-classification.mjs
 * parity witnesses call. Each case runs that exported function against a temporary git repo holding canonical
 * and the three copies, with the off-rail session markers (.routekit/hooks.bak, .rks/active-scope.json) created
 * on disk, so the code under test is the code the witnesses run.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifierCopyDrift,
  CLASSIFIER_CANONICAL,
  CLASSIFIER_DEPLOYED,
  CLASSIFIER_COPIES,
} from "../helpers/classifier-copy-parity.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHARED = "packages/mcp-rks/src/shared/read-classification.mjs";
const TEMPLATE = "templates/generic/.routekit/hooks/lib/read-classification.mjs";
const COMMITTED = "export const classifier = 1;\n";
const EDITED = "export const classifier = 2;\n";
const HEAD_LOOKUP_FAILED = "git show HEAD:.routekit/hooks/lib/read-classification.mjs exited";
const SLOW = 30_000;
const fixtureDirs = [];

afterAll(() => {
  for (const dir of fixtureDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixtureGit(root, args) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  const r = spawnSync("git", ["-c", "user.name=rks-test", "-c", "user.email=rks-test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
}

function write(root, rel, content) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/**
 * A git repo holding canonical, the shared and template copies (COMMITTED) and the deployed copy (deployed).
 * commit: false leaves the repo with no commit; commitDeployed: false commits every file but the deployed copy.
 */
function fixtureRepo({ commit = true, commitDeployed = true, deployed = COMMITTED } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-classifier-parity-"));
  fixtureDirs.push(root);
  fixtureGit(root, ["init", "-q"]);
  for (const rel of [CLASSIFIER_CANONICAL, SHARED, TEMPLATE]) write(root, rel, COMMITTED);
  write(root, CLASSIFIER_DEPLOYED, deployed);
  if (commit) {
    fixtureGit(root, ["add", CLASSIFIER_CANONICAL, SHARED, TEMPLATE, ...(commitDeployed ? [CLASSIFIER_DEPLOYED] : [])]);
    fixtureGit(root, ["commit", "-q", "-m", "fixture"]);
  }
  return root;
}

/** The session changed the classifier: canonical, shared and template hold EDITED; the deployed copy is untouched. */
function editClassifier(root) {
  for (const rel of [CLASSIFIER_CANONICAL, SHARED, TEMPLATE]) write(root, rel, EDITED);
}

function markSession(root, { bak = true, scope = true } = {}) {
  if (bak) fs.mkdirSync(path.join(root, ".routekit", "hooks.bak"), { recursive: true });
  if (scope) write(root, ".rks/active-scope.json", "{}\n");
}

/** Runs fn with process.env overrides applied, restoring every overridden key afterwards. */
function withEnv(overrides, fn) {
  const saved = {};
  for (const k of Object.keys(overrides)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("classifierCopyDrift — outside an off-rail session", () => {
  it("passes when every copy is byte-equal to canonical", () => {
    const root = fixtureRepo();
    expect(classifierCopyDrift(root)).toEqual([]);
  }, SLOW);

  it("reports a deployed copy equal to HEAD's committed copy but not to canonical when no marker exists", () => {
    const root = fixtureRepo();
    editClassifier(root);
    expect(classifierCopyDrift(root)).toEqual([CLASSIFIER_DEPLOYED]);
  }, SLOW);

  it("treats .routekit/hooks.bak with no .rks/active-scope.json as no session", () => {
    const root = fixtureRepo();
    editClassifier(root);
    markSession(root, { scope: false });
    expect(fs.existsSync(path.join(root, ".routekit", "hooks.bak"))).toBe(true);
    expect(classifierCopyDrift(root)).toEqual([CLASSIFIER_DEPLOYED]);
  }, SLOW);

  it("treats .rks/active-scope.json with no .routekit/hooks.bak as no session", () => {
    const root = fixtureRepo();
    editClassifier(root);
    markSession(root, { bak: false });
    expect(fs.existsSync(path.join(root, ".rks", "active-scope.json"))).toBe(true);
    expect(classifierCopyDrift(root)).toEqual([CLASSIFIER_DEPLOYED]);
  }, SLOW);

  it("compares bytes, so two copies that decode to the same utf8 string still differ", () => {
    const root = fixtureRepo();
    const a = Buffer.from([0x61, 0xff, 0x0a]);
    const b = Buffer.from([0x61, 0xfe, 0x0a]);
    for (const rel of [CLASSIFIER_CANONICAL, ...CLASSIFIER_COPIES]) write(root, rel, a);
    write(root, SHARED, b);
    expect(a.toString("utf8")).toBe(b.toString("utf8"));
    expect(classifierCopyDrift(root)).toEqual([SHARED]);
  }, SLOW);
});

describe("classifierCopyDrift — during an off-rail session", () => {
  it("tolerates a deployed copy byte-equal to HEAD's committed copy after the session changed the classifier", () => {
    const root = fixtureRepo();
    editClassifier(root);
    markSession(root);
    expect(classifierCopyDrift(root)).toEqual([]);
  }, SLOW);

  it("passes when the session did not change the classifier", () => {
    const root = fixtureRepo();
    markSession(root);
    expect(classifierCopyDrift(root)).toEqual([]);
  }, SLOW);

  it("reports a deployed copy equal to canonical but not to HEAD's committed copy", () => {
    const root = fixtureRepo();
    editClassifier(root);
    write(root, CLASSIFIER_DEPLOYED, EDITED);
    markSession(root);
    expect(classifierCopyDrift(root)).toEqual([CLASSIFIER_DEPLOYED]);
  }, SLOW);

  it("reports a hand-edited deployed copy equal to neither canonical nor HEAD's committed copy", () => {
    const root = fixtureRepo();
    editClassifier(root);
    write(root, CLASSIFIER_DEPLOYED, "export const handEdited = true;\n");
    markSession(root);
    expect(classifierCopyDrift(root)).toEqual([CLASSIFIER_DEPLOYED]);
  }, SLOW);

  it("reports a deployed copy that is staged but not committed", () => {
    const root = fixtureRepo();
    editClassifier(root);
    write(root, CLASSIFIER_DEPLOYED, "export const staged = true;\n");
    fixtureGit(root, ["add", CLASSIFIER_DEPLOYED]);
    markSession(root);
    expect(classifierCopyDrift(root)).toEqual([CLASSIFIER_DEPLOYED]);
  }, SLOW);

  it("reports single-byte differences from HEAD's committed copy", () => {
    const variants = [
      ["trailing newline removed", COMMITTED.slice(0, -1)],
      ["CRLF line ending", COMMITTED.slice(0, -1) + String.fromCharCode(13, 10)],
      ["UTF-8 BOM", String.fromCharCode(0xfeff) + COMMITTED],
    ];
    const results = variants.map(([label, content]) => {
      const root = fixtureRepo();
      editClassifier(root);
      write(root, CLASSIFIER_DEPLOYED, content);
      markSession(root);
      return [label, classifierCopyDrift(root)];
    });
    expect(results).toEqual(variants.map(([label]) => [label, [CLASSIFIER_DEPLOYED]]));
  }, SLOW);
});

describe("classifierCopyDrift — shared and template copies", () => {
  it("reports a stale shared copy outside and during a session", () => {
    const root = fixtureRepo();
    editClassifier(root);
    write(root, SHARED, COMMITTED);
    const outside = classifierCopyDrift(root);
    markSession(root);
    const inside = classifierCopyDrift(root);
    expect(outside).toEqual([SHARED, CLASSIFIER_DEPLOYED]);
    expect(inside).toEqual([SHARED]);
  }, SLOW);

  it("reports a stale template copy outside and during a session", () => {
    const root = fixtureRepo();
    editClassifier(root);
    write(root, TEMPLATE, COMMITTED);
    const outside = classifierCopyDrift(root);
    markSession(root);
    const inside = classifierCopyDrift(root);
    expect(outside).toEqual([CLASSIFIER_DEPLOYED, TEMPLATE]);
    expect(inside).toEqual([TEMPLATE]);
  }, SLOW);
});

describe("classifierCopyDrift — HEAD lookup", () => {
  it("throws during a session when the repo has no commit", () => {
    const root = fixtureRepo({ commit: false });
    markSession(root);
    expect(() => classifierCopyDrift(root)).toThrow(HEAD_LOOKUP_FAILED);
  }, SLOW);

  it("throws during a session when the deployed copy is not in HEAD", () => {
    const root = fixtureRepo({ commitDeployed: false });
    markSession(root);
    expect(() => classifierCopyDrift(root)).toThrow(HEAD_LOOKUP_FAILED);
  }, SLOW);

  it("throws during a session when git cannot be run", () => {
    const root = fixtureRepo();
    markSession(root);
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), "rks-classifier-nobin-"));
    fixtureDirs.push(emptyBin);
    let error = null;
    withEnv({ PATH: emptyBin }, () => {
      try {
        classifierCopyDrift(root);
      } catch (err) {
        error = err;
      }
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("ENOENT");
  }, SLOW);

  it("ignores ambient GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE", () => {
    const root = fixtureRepo();
    editClassifier(root);
    markSession(root);
    const other = fixtureRepo({ deployed: "export const otherRepo = true;\n" });
    const drift = withEnv(
      { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, ".git", "index") },
      () => classifierCopyDrift(root),
    );
    expect(drift).toEqual([]);
  }, SLOW);
});

describe("classifierCopyDrift — copy paths", () => {
  it("throws on a missing copy rather than skipping it", () => {
    const root = fixtureRepo();
    fs.rmSync(path.join(root, TEMPLATE));
    expect(() => classifierCopyDrift(root)).toThrow("ENOENT");
  }, SLOW);

  it("CLASSIFIER_COPIES is exactly the three vendored copies and is frozen", () => {
    expect([...CLASSIFIER_COPIES]).toEqual([SHARED, CLASSIFIER_DEPLOYED, TEMPLATE]);
    expect(Object.isFrozen(CLASSIFIER_COPIES)).toBe(true);
    expect(CLASSIFIER_CANONICAL).toBe("packages/hooks/lib/read-classification.mjs");
  });

  it("throws for any path that is not exactly one of the three copies", () => {
    const root = fixtureRepo();
    const rels = [
      ".routekit/hooks.bak/lib/read-classification.mjs",
      ".routekit/hooks/lib/../lib/read-classification.mjs",
      "./.routekit/hooks/lib/read-classification.mjs",
      ".routekit/hooks/lib/read-classification.mjs.bak",
      CLASSIFIER_CANONICAL,
    ];
    const messages = rels.map((rel) => {
      try {
        classifierCopyDrift(root, [rel]);
        return "returned";
      } catch (err) {
        return err.message;
      }
    });
    expect(messages).toEqual(rels.map((rel) => `not a read-classification.mjs copy: ${rel}`));
  }, SLOW);
});

describe("classifierCopyDrift — the witnesses call it", () => {
  it("both parity rows compute drift through classifierCopyDrift", () => {
    const unit = fs.readFileSync(path.join(REPO_ROOT, "tests/unit/read-hook-nonexistent-path-create.test.mjs"), "utf8");
    const integration = fs.readFileSync(path.join(REPO_ROOT, "tests/integration/harness-session-output-read-allowance.test.mjs"), "utf8");
    expect(unit).toContain("const drifted = classifierCopyDrift(REPO_ROOT, copies);");
    expect(integration).toContain("const drifted = classifierCopyDrift(PROJECT_ROOT, COPIES.slice(1));");
    expect(integration).not.toContain("rest[i] === first");
  });
});
