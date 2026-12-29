/**
 * backlog.fix.exec-write-ledger-own-project-only (mock tier).
 *
 * runApplyTool records each applied path into the write ledger that session-state.mjs bound at
 * load. That ledger governs reads in ITS project only, so an apply on a different project root must
 * record nothing there, while an apply on the ledger's own root (also through a trailing separator
 * or a symlink) records exactly as before.
 *
 * Every root here is a temp directory from tests/helpers/tmp.mjs. ROUTEKIT_PROJECT_ROOT and
 * CLAUDE_PROJECT_DIR are pinned to LEDGER_ROOT BEFORE any session-state copy loads, and beforeAll
 * asserts that binding before any apply runs, so nothing here reads or writes the live repo's
 * .rks/session/state.json. Only loadContext (server/project.mjs) is mocked, so the live
 * projects/index.jsonl is never touched; exec.mjs and both session-state copies are the real modules.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir } from "../helpers/tmp.mjs";

const h = vi.hoisted(() => ({ root: null }));
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadContext: vi.fn(async (projectId) => ({ record: { id: projectId, root: h.root }, projectJson: { baseBranch: "staging" } })),
}));

// Collaborator stub: exec's post-commit auto-embed would load an embedding model; it is not under test.
vi.mock("@routekit/rag", async (importOriginal) => ({
  ...(await importOriginal()),
  embedScopedFiles: vi.fn(async () => ({ ok: true, filesEmbedded: 0 })),
}));

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GIT_TIMEOUT = 15_000;
const PROJECT_ID = "wl-own";

function initRepo(root) {
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/\n");
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  const steps = [
    ["init", "-q", "-b", "staging"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-q", "-m", "baseline"],
  ];
  for (const args of steps) {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
    if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
  }
  return root;
}

// Real paths, so the only root that differs from the ledger root by path.resolve but not by
// realpath is the symlink this file creates on purpose.
const TMP_REAL = fs.realpathSync(os.tmpdir());
const LEDGER_ROOT = initRepo(fs.realpathSync(makeTempDir("wl-own-ledger")));
const OTHER_ROOT = initRepo(fs.realpathSync(makeTempDir("wl-own-other")));
const LINK_PARENT = fs.realpathSync(makeTempDir("wl-own-link"));
const LINK_ROOT = path.join(LINK_PARENT, "ledger-link");
const LEDGER_STATE = path.join(LEDGER_ROOT, ".rks", "session", "state.json");

// BEFORE the imports below: every session-state copy binds its state path at load.
const ENV_KEYS = ["ROUTEKIT_PROJECT_ROOT", "CLAUDE_PROJECT_DIR", "RKS_PROJECT_ROOT"];
const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.ROUTEKIT_PROJECT_ROOT = LEDGER_ROOT;
process.env.CLAUDE_PROJECT_DIR = LEDGER_ROOT;
delete process.env.RKS_PROJECT_ROOT;

const { runApplyTool } = await import("../../packages/mcp-rks/src/server/exec.mjs");
const mcpCopy = await import("../../packages/mcp-rks/src/shared/session-state.mjs");
const hooksCopy = await import("../../packages/hooks/lib/session-state.mjs");

const SESSION_STATE_COPIES = [
  "packages/hooks/lib/session-state.mjs",
  "packages/mcp-rks/src/shared/session-state.mjs",
  ".routekit/hooks/lib/session-state.mjs",
  "templates/generic/.routekit/hooks/lib/session-state.mjs",
];
const BLOCK = "export function sessionStateProjectRoot() {\n  return PROJECT_DIR;\n}\n";
const readCopy = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

function writePlan(root, label, steps) {
  const runDir = path.join(root, ".rks", "runs", "2026-12-27T00-00-00-000Z_" + label);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ slug: label, status: "executable", steps }, null, 2));
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ projectId: PROJECT_ID, timestamps: {}, telemetry: { outcome: "planned" } }));
  return runDir;
}

async function applyCreate(root, label, files) {
  h.root = root;
  writePlan(root, label, files.map((f) => ({ action: "create_file", path: f, content: label + "\n" })));
  return runApplyTool({ projectId: PROJECT_ID, label, force: true });
}

const grant = (p) => {
  const v = hooksCopy.hasValidProvenance(p);
  return { valid: v.valid, source: v.source };
};
const SESSION_WRITE = { valid: true, source: "session_write" };

beforeAll(() => {
  // Nothing below means anything, and the live state file is at risk, unless every root is a temp
  // directory and the ledger is bound to LEDGER_ROOT rather than the repo.
  expect(LEDGER_ROOT.startsWith(TMP_REAL + path.sep)).toBe(true);
  expect(OTHER_ROOT.startsWith(TMP_REAL + path.sep)).toBe(true);
  expect(LINK_PARENT.startsWith(TMP_REAL + path.sep)).toBe(true);
  expect(mcpCopy.sessionStateProjectRoot()).toBe(LEDGER_ROOT);
  expect(hooksCopy.sessionStateProjectRoot()).toBe(LEDGER_ROOT);
  expect(LEDGER_ROOT).not.toBe(REPO_ROOT);
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
  for (const p of [LINK_PARENT, OTHER_ROOT, LEDGER_ROOT]) fs.rmSync(p, { recursive: true, force: true });
});

describe("sessionStateProjectRoot: the root each session-state copy bound at load", () => {
  it("hooks and mcp-rks copies return the load-time root after the root variables are repointed", () => {
    let observed;
    try {
      process.env.ROUTEKIT_PROJECT_ROOT = OTHER_ROOT;
      process.env.CLAUDE_PROJECT_DIR = OTHER_ROOT;
      observed = [hooksCopy.sessionStateProjectRoot(), mcpCopy.sessionStateProjectRoot()];
    } finally {
      process.env.ROUTEKIT_PROJECT_ROOT = LEDGER_ROOT;
      process.env.CLAUDE_PROJECT_DIR = LEDGER_ROOT;
    }
    expect(observed).toEqual([LEDGER_ROOT, LEDGER_ROOT]);
  });

  it("all four copies carry the identical sessionStateProjectRoot block", () => {
    const missing = SESSION_STATE_COPIES.filter((rel) => !readCopy(rel).includes(BLOCK));
    expect(SESSION_STATE_COPIES).toHaveLength(4);
    expect(missing).toEqual([]);
  });

  it("the hooks and mcp-rks copies stay byte-identical", () => {
    expect(readCopy("packages/hooks/lib/session-state.mjs")).toBe(readCopy("packages/mcp-rks/src/shared/session-state.mjs"));
  });
});

describe("runApplyTool on a different project root records nothing in the ledger", () => {
  it("leaves an absent ledger state file absent and still returns ok with its appliedFiles", async () => {
    expect(fs.existsSync(LEDGER_STATE)).toBe(false);
    const res = await applyCreate(OTHER_ROOT, "cross-absent", ["notes/cross-a.md"]);
    expect(res.ok).toBe(true);
    expect(res.appliedFiles).toContain("notes/cross-a.md");
    expect(fs.existsSync(path.join(OTHER_ROOT, "notes", "cross-a.md"))).toBe(true);
    expect(fs.existsSync(LEDGER_STATE)).toBe(false);
    expect(grant("notes/cross-a.md").valid).toBe(false);
  }, 60_000);

  it("leaves an existing ledger state file byte-identical and still returns ok with its appliedFiles", async () => {
    mcpCopy.recordWrittenPath("seed/present.md");
    expect(fs.existsSync(LEDGER_STATE)).toBe(true);
    const before = fs.readFileSync(LEDGER_STATE);
    const res = await applyCreate(OTHER_ROOT, "cross-present", ["notes/cross-b.md"]);
    expect(res.ok).toBe(true);
    expect(res.appliedFiles).toContain("notes/cross-b.md");
    expect(fs.existsSync(path.join(OTHER_ROOT, "notes", "cross-b.md"))).toBe(true);
    expect(fs.readFileSync(LEDGER_STATE).equals(before)).toBe(true);
  }, 60_000);
});

describe("runApplyTool on the ledger root records every applied path", () => {
  it("records each applied path and the hooks gate grants session_write for each", async () => {
    const files = ["notes/own-1.md", "notes/own-2.md"];
    const res = await applyCreate(LEDGER_ROOT, "own-root", files);
    expect(res.ok).toBe(true);
    expect(res.appliedFiles).toEqual(expect.arrayContaining(files));
    expect(files.map(grant)).toEqual([SESSION_WRITE, SESSION_WRITE]);
    // Anti-vacuity: a gate that granted everything would pass the line above.
    expect(grant("notes/never-applied.md").valid).toBe(false);
  }, 60_000);

  it("a projectRoot with a trailing separator counts as the ledger root", async () => {
    const res = await applyCreate(LEDGER_ROOT + path.sep, "own-trailing", ["notes/own-trailing.md"]);
    expect(res.ok).toBe(true);
    expect(res.appliedFiles).toContain("notes/own-trailing.md");
    expect(grant("notes/own-trailing.md")).toEqual(SESSION_WRITE);
  }, 60_000);

  it("a projectRoot that resolves to the ledger root through a symlink counts as the ledger root", async () => {
    fs.symlinkSync(LEDGER_ROOT, LINK_ROOT, "dir");
    // The realpath comparison is what must match here, not path.resolve.
    expect(path.resolve(LINK_ROOT)).not.toBe(LEDGER_ROOT);
    expect(fs.realpathSync(LINK_ROOT)).toBe(LEDGER_ROOT);
    const res = await applyCreate(LINK_ROOT, "own-link", ["notes/own-link.md"]);
    expect(res.ok).toBe(true);
    expect(res.appliedFiles).toContain("notes/own-link.md");
    expect(fs.existsSync(path.join(LEDGER_ROOT, "notes", "own-link.md"))).toBe(true);
    expect(grant("notes/own-link.md")).toEqual(SESSION_WRITE);
  }, 60_000);
});
