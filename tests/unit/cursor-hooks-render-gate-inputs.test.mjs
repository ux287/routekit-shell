import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// backlog.fix.cursor-hooks-render-gate-seed-and-generator-identity (AC1, AC7, named export).
// Every fixture lives under os.tmpdir(). HOME is a temp dir for every spawn this file makes or causes: the
// beforeEach sets process.env.HOME and the git helper builds its env at spawn time. Every spawn passes timeout.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ctlRender = vi.hoisted(() => ({ render: vi.fn() }));
vi.mock("../../scripts/sync-cursor-hooks.mjs", async (importOriginal) => {
  const real = await importOriginal();
  ctlRender.render.mockImplementation(real.renderShellCursorHooks);
  return { ...real, renderShellCursorHooks: (...a) => ctlRender.render(...a) };
});

import * as audit from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const AUDIT_SRC = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/guardrails-audit.mjs"), "utf8");
const SETTINGS_REL = ".claude/settings.json";
const HOOKS_REL = ".cursor/hooks.json";
const GENERATOR_REL = "scripts/sync-cursor-hooks.mjs";
const SETTINGS = {
  hooks: { PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "node .routekit/hooks/write/w.mjs" }] }], PostToolUse: [] },
};

const made = [];
let savedHome;
const gitEnv = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@test.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@test.com",
});
const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000, env: gitEnv() });

beforeEach(() => {
  savedHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-inputs-home-"));
  made.push(home);
  process.env.HOME = home;
  ctlRender.render.mockClear();
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  while (made.length) {
    const d = made.pop();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

/** A committed baseline (settings, byte-identical generator, render seeded with null); the worktree holds the true render seeded from that commit. */
async function fixture() {
  const actual = await vi.importActual("../../scripts/sync-cursor-hooks.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-render-inputs-"));
  made.push(dir);
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, SETTINGS_REL), JSON.stringify(SETTINGS, null, 2) + "\n");
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, GENERATOR_REL), path.join(dir, GENERATOR_REL));
  fs.mkdirSync(path.join(dir, ".cursor"), { recursive: true });
  const base = actual.renderShellCursorHooks({ repoRoot: dir, seed: null });
  expect(base.status).toBe("rendered");
  fs.writeFileSync(path.join(dir, HOOKS_REL), base.bytes);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@test.com"]);
  git(dir, ["config", "user.name", "test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "chore: baseline"]);
  const commit = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  const seeded = actual.renderShellCursorHooks({ repoRoot: dir, seed: base.bytes });
  expect(seeded.status).toBe("rendered");
  fs.writeFileSync(path.join(dir, HOOKS_REL), seeded.bytes);
  return { dir, commit };
}

/** The block comment immediately preceding the function declaration, normalised to one lower-case line. */
function docCommentBefore(src) {
  const m = /(?:export\s+)?async function generatedCursorHooksRenderCause\(/.exec(src);
  if (!m) return null;
  const head = src.slice(0, m.index).trimEnd();
  if (!head.endsWith("*/")) return null;
  return head
    .slice(head.lastIndexOf("/**"))
    .split("\n")
    .map((l) => l.replace(/^\s*\/?\*+\/?\s?/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

describe("generatedCursorHooksRenderCause gate inputs", () => {
  it("generatedCursorHooksRenderCause is a named export of guardrails-audit.mjs", () => {
    expect(typeof audit.generatedCursorHooksRenderCause).toBe("function");
  });

  it("AC1 an absent or invalid session start commit returns a named cause before any read or render", async () => {
    const fx = await fixture();
    const readSpy = vi.spyOn(fs, "readFileSync");
    const outcomes = [];
    let ok;
    let controlHooksReads = 0;
    let controlRenderCalls = 0;
    try {
      for (const bad of [undefined, null, "", "HEAD"]) {
        readSpy.mockClear();
        ctlRender.render.mockClear();
        const cause = await audit.generatedCursorHooksRenderCause(fx.dir, bad);
        outcomes.push({
          bad: String(bad),
          isString: typeof cause === "string",
          namesStartCommit: typeof cause === "string" && /session start commit/i.test(cause),
          notGenericRender: typeof cause === "string" && !cause.startsWith("render failed:"),
          hooksReads: readSpy.mock.calls.filter((c) => String(c[0]).endsWith(HOOKS_REL)).length,
          renderCalls: ctlRender.render.mock.calls.length,
        });
      }

      // Positive control, with the SAME read spy still installed: a valid commit id with the true render and a
      // byte-identical generator passes and renders, and the spy records the module's read of .cursor/hooks.json.
      // Without this, hooksReads: 0 above would also hold if the spy never intercepted the module's fs.readFileSync.
      readSpy.mockClear();
      ctlRender.render.mockClear();
      ok = await audit.generatedCursorHooksRenderCause(fx.dir, fx.commit);
      controlHooksReads = readSpy.mock.calls.filter((c) => String(c[0]).endsWith(HOOKS_REL)).length;
      controlRenderCalls = ctlRender.render.mock.calls.length;
    } finally {
      readSpy.mockRestore();
    }
    const expected = (bad) => ({ bad, isString: true, namesStartCommit: true, notGenericRender: true, hooksReads: 0, renderCalls: 0 });
    expect(outcomes).toEqual(["undefined", "null", "", "HEAD"].map(expected));
    expect({ ok, spyCaughtHooksRead: controlHooksReads >= 1, rendered: controlRenderCalls >= 1 })
      .toEqual({ ok: null, spyCaughtHooksRead: true, rendered: true });
  });

  it("AC7 the doc comment states the shipped renderer, the never-executed project generator, byte identity and the null seed", () => {
    const doc = docCommentBefore(AUDIT_SRC);
    expect(doc).not.toBeNull();
    expect({
      shippedIntentional: /shipped/.test(doc) && /intentional/.test(doc),
      neverExecuted: /never[^.]*execut/.test(doc),
      byteIdentity: /byte[- ]identi/.test(doc),
      nullSeed: /seed[^.]*\bnull\b/.test(doc),
    }).toEqual({ shippedIntentional: true, neverExecuted: true, byteIdentity: true, nullSeed: true });
  });
});
