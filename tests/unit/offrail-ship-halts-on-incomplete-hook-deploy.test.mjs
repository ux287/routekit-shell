/**
 * backlog.fix.offrail-ship-halts-on-incomplete-hook-deploy: source-text checks for the hook_deploy_incomplete halt.
 *
 * backlog.fix.hook-deploy-halt-mocked-tests-leave-unit-tier rewrote this file in place. Its mocked-sync behavioural
 * cases loaded a fresh guardrails-audit.mjs graph (well over 1000 lines) after a module reset, which
 * tests/unit/unit-tier-purity.test.mjs rule (b) assigns to the integration tier. They moved, titles and assertions
 * unchanged, to tests/integration/offrail-ship-hook-deploy-halt-mocked-sync.test.mjs, with their fixture in
 * tests/helpers/hook-deploy-halt-fixture.mjs. The unmocked end-to-end proof lives in
 * tests/integration/offrail-ship-halts-on-incomplete-hook-deploy.test.mjs.
 *
 * The cases left here only read files: no module reset, no re-import and no subprocess. The first two titles and
 * assertions are unchanged; the last two witness the move.
 *
 * Run:
 *   npx vitest run --config vitest.config.unit.mjs tests/unit/offrail-ship-halts-on-incomplete-hook-deploy.test.mjs
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("offrail ship halts on incomplete hook deploy", () => {
  it("runHookDeploy comments no longer promise the ship is never aborted", () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, "packages", "mcp-rks", "src", "server", "guardrails-audit.mjs"), "utf8");

    expect(source).not.toContain("NEVER aborts the ship.");
    expect(source).not.toContain("this failure must not abort the ship");
    expect(source).toContain("hook_deploy_incomplete");
  });

  it("CLAUDE.md off-rail build sequence lists the hook_deploy_incomplete halt", () => {
    const md = fs.readFileSync(path.join(REPO_ROOT, "CLAUDE.md"), "utf8");
    const start = md.indexOf("**Off-rail build sequence**");
    const end = md.indexOf("**`rks_guardrails_off` gate responses**");
    const sequence = start >= 0 && end > start ? md.slice(start, end) : "";

    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(sequence).toContain("- `haltReason: 'hook_deploy_incomplete'` — ");
    expect(sequence).toContain("- `haltReason: 'out_of_scope_changes'` — ");
    expect(sequence).toContain("- `haltReason: 'no_scope'` — ");
    expect(sequence).toMatch(/report it to the user/);
    expect(sequence).toContain("Do NOT retry with a wider scope");
  });

  it("the mocked-sync cases left the unit tier for the integration tier", () => {
    const self = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    const mockedSyncPath = path.join(REPO_ROOT, "tests", "integration", "offrail-ship-hook-deploy-halt-mocked-sync.test.mjs");

    expect(self).not.toContain(["reset", "Modules"].join(""));
    expect(self).not.toContain(["do", "Mock("].join(""));
    expect(fs.existsSync(mockedSyncPath)).toBe(true);
    expect(fs.readFileSync(mockedSyncPath, "utf8")).toContain("halts before any branch or commit when the hook sync throws");
  });

  it("the end-to-end integration header points at the mocked-sync file", () => {
    const header = fs.readFileSync(path.join(REPO_ROOT, "tests", "integration", "offrail-ship-halts-on-incomplete-hook-deploy.test.mjs"), "utf8");

    expect(header).toContain("tests/integration/offrail-ship-hook-deploy-halt-mocked-sync.test.mjs");
    expect(header).not.toContain("live in tests/unit/offrail-ship-halts-on-incomplete-hook-deploy.test.mjs");
  });
});
