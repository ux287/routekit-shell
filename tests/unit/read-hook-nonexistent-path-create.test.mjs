/**
 * backlog.fix.read-hook-nonexistent-path-create
 * A Read of an in-project path that does not exist yet is admitted by both Read hooks,
 * after the off-rail scope check, and only for paths inside the project root.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifierCopyDrift } from "../helpers/classifier-copy-parity.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK_SRC = path.join(REPO_ROOT, "packages", "hooks", "read", "redirect-read-to-agent.mjs");

// Classifier project root, fixed before the dynamic import (mirrors read-classification.test.mjs).
const CLS_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rks-nonexistent-cls-"));
fs.mkdirSync(path.join(CLS_ROOT, ".rks", "session"), { recursive: true });
fs.mkdirSync(path.join(CLS_ROOT, "src"), { recursive: true });
fs.writeFileSync(path.join(CLS_ROOT, "src", "existing.txt"), "present\n");
const prevEnv = {
  CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR,
  ROUTEKIT_PROJECT_ROOT: process.env.ROUTEKIT_PROJECT_ROOT,
  RKS_PROJECT_ROOT: process.env.RKS_PROJECT_ROOT,
};
delete process.env.ROUTEKIT_PROJECT_ROOT;
delete process.env.RKS_PROJECT_ROOT;
process.env.CLAUDE_PROJECT_DIR = CLS_ROOT;
const { classifyReadIntent } = await import("../../packages/hooks/lib/read-classification.mjs");

afterAll(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(CLS_ROOT, { recursive: true, force: true });
});

const baseConfig = {
  mode: "block",
  rag_path_ttl_turns: 3,
  user_path_ttl_turns: 5,
  exploration_detection: { threshold: 0.6 },
  runtime_paths: [".routekit/*.yaml", "package.json", "CLAUDE.md"],
  strict_rag_paths: ["notes/*", "docs/*"],
};

function classifyRead(targetPath) {
  return classifyReadIntent({
    targetPath,
    toolName: "Read",
    toolInput: { file_path: targetPath },
    config: baseConfig,
  });
}

function runReadHook(root, filePath) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root, RKS_GUARDRAILS: "" };
  delete env.ROUTEKIT_PROJECT_ROOT;
  delete env.RKS_PROJECT_ROOT;
  const r = spawnSync(process.execPath, [HOOK_SRC], {
    input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: filePath } }),
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error };
}

const isDeny = (r) => r.status === 2 || r.stdout.includes('"permissionDecision":"deny"');

describe("redirect-read-to-agent — Read of a nonexistent path", () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-nonexistent-hook-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("allows a Read of a nonexistent in-project path with no provenance", () => {
    const target = path.join(root, ".cursor", "hook-edit-test.txt");
    expect(fs.existsSync(target)).toBe(false);
    const r = runReadHook(root, target);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(isDeny(r)).toBe(false);
  });

  it("still denies a Read of an existing path with no provenance", () => {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const target = path.join(root, "src", "existing.txt");
    fs.writeFileSync(target, "present\n");
    const r = runReadHook(root, target);
    expect(r.error).toBeUndefined();
    expect(isDeny(r)).toBe(true);
    expect(`${r.stdout}${r.stderr}`).toContain("No provenance for");
  });

  it("still denies a nonexistent path outside allowedFiles during an off-rail session", () => {
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".rks", "active-scope.json"),
      JSON.stringify({ allowedFiles: ["src/allowed.mjs"] }),
    );
    const target = path.join(root, "src", "not-yet-created.txt");
    expect(fs.existsSync(target)).toBe(false);
    const r = runReadHook(root, target);
    expect(r.error).toBeUndefined();
    expect(isDeny(r)).toBe(true);
  });
});

describe("classifyReadIntent — nonexistent_path rule", () => {
  it("allows a Read of a nonexistent project path with reason nonexistent_path", () => {
    expect(fs.existsSync(path.join(CLS_ROOT, "src", "not-yet-created.txt"))).toBe(false);
    const result = classifyRead("src/not-yet-created.txt");
    expect(result.allowed).toBe(true);
    expect(result.reason).toBe("nonexistent_path");
  });

  it("keeps the previous block for an existing path with no other allowance", () => {
    const result = classifyRead("src/existing.txt");
    expect(result.allowed).toBe(false);
    expect(result.reason).not.toBe("nonexistent_path");
  });

  it("does not apply the rule to Glob or Grep", () => {
    const reasons = ["Glob", "Grep"].map(
      (toolName) =>
        classifyReadIntent({
          targetPath: "src/not-yet-created-dir",
          toolName,
          toolInput: { pattern: "**/*.txt", path: "src/not-yet-created-dir" },
          config: baseConfig,
        }).reason,
    );
    expect(reasons).toHaveLength(2);
    expect(reasons).not.toContain("nonexistent_path");
  });

  it("does not apply the rule to a nonexistent absolute path outside the project root", () => {
    const outside = path.join(os.tmpdir(), `rks-outside-${process.pid}-${Date.now()}`, "x.txt");
    expect(fs.existsSync(outside)).toBe(false);
    const result = classifyRead(outside);
    expect(result.reason).not.toBe("nonexistent_path");
    expect(result.allowed).toBe(false);
  });

  it("keeps strict RAG path precedence for a nonexistent notes/ path", () => {
    const result = classifyRead("notes/not-yet-created.md");
    expect(result.allowed).toBe(false);
    expect(result.reason).not.toBe("nonexistent_path");
  });
});

describe("copy parity", () => {
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel));
  // An off-rail session moves .routekit/hooks tiers aside into .routekit/hooks.bak. Only then may a
  // missing deployed copy be skipped; outside off-rail a missing copy is kept and fails the read.
  const offRail = fs.existsSync(path.join(REPO_ROOT, ".routekit", "hooks.bak"));
  const present = (rel) =>
    !rel.startsWith(".routekit/") || !offRail || fs.existsSync(path.join(REPO_ROOT, rel));

  it("the four read-classification.mjs copies are byte-identical", () => {
    const src = read("packages/hooks/lib/read-classification.mjs");
    expect(src.toString("utf8")).toContain("nonexistent_path");
    const copies = [
      ".routekit/hooks/lib/read-classification.mjs",
      "templates/generic/.routekit/hooks/lib/read-classification.mjs",
      "packages/mcp-rks/src/shared/read-classification.mjs",
    ].filter(present);
    // Buffer comparison against canonical through the one shared check, with its one off-rail tolerance
    // (tests/helpers/classifier-copy-parity.mjs). @see backlog.fix.classifier-parity-witnesses-tolerate-offrail-deployed-lag
    const drifted = classifierCopyDrift(REPO_ROOT, copies);
    expect(drifted).toEqual([]);
  });

  it("the three redirect-read-to-agent.mjs copies are byte-identical", () => {
    const src = read("packages/hooks/read/redirect-read-to-agent.mjs");
    expect(src.toString("utf8")).toContain("lstatSync(absolutePath)");
    expect(src.toString("utf8")).not.toContain("existsSync(absolutePath)");
    const copies = [
      ".routekit/hooks/read/redirect-read-to-agent.mjs",
      "templates/generic/.routekit/hooks/read/redirect-read-to-agent.mjs",
    ].filter(present);
    const drifted = copies.filter((rel) => !read(rel).equals(src));
    expect(drifted).toEqual([]);
  });
});

describe("redirect hook docblock", () => {
  it("lists the nonexistent-path allowance in the allowed-reads header", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages/hooks/read/redirect-read-to-agent.mjs"), "utf8");
    expect(src).toContain("A Read of an in-project path that does not exist yet");
  });
});
