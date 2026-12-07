/**
 * backlog.feat.local-issue-notes — notes/issues.* never reaches the public mirror.
 * Resolves the live rks-public profile against a temp git fixture (pattern:
 * tests/unit/publish-rks-public-profile.test.mjs). A notes/public.* file is the positive control.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { generateIncludeArgs, applyExclude } from "../../packages/mcp-rks/src/server/publish.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROFILES_PATH = path.join(REPO_ROOT, ".routekit/publish-profiles.yaml");
const ISSUE_NOTE = "notes/issues.2026.12.05.example.md";
const PUBLIC_NOTE = "notes/public.guide.example.md";
const GIT_TIMEOUT = 30_000;
let repo = null;

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: GIT_TIMEOUT });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

describe("local issue notes — publish privacy", () => {
  afterAll(() => {
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
  });

  it("the rks-public include set resolved with applyExclude never contains a notes/issues.* note", () => {
    const profile = yaml.load(fs.readFileSync(PROFILES_PATH, "utf-8")).profiles["rks-public"];
    expect(profile).toBeTruthy();
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "rks-issue-privacy-"));
    for (const rel of [ISSUE_NOTE, PUBLIC_NOTE]) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), "# fixture\n");
    }
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@rks.dev"]);
    git(repo, ["config", "user.name", "t"]);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "fixture"]);
    const resolved = applyExclude(generateIncludeArgs(profile, repo), profile.exclude);
    expect(resolved).toContain(PUBLIC_NOTE);
    expect(resolved).not.toContain(ISSUE_NOTE);
  });
});
