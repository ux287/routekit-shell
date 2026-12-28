/**
 * backlog.fix.done-in-code-evidence-redirect-edit-gate-literals
 *
 * Pins the two re-pinned doneInCode evidence literals for
 * packages/hooks/write/redirect-edit-to-governor.mjs to the full notAllowed-gated
 * early-exit lines, and checks that no manifest evidence literal still carries an
 * ungated form. Reads repo files only; spawns no subprocess.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MANIFEST_PATH = path.join(REPO_ROOT, "scripts/backlog-archive-manifest.json");
const HOOK = "packages/hooks/write/redirect-edit-to-governor.mjs";
// The deployed copy. An off-rail session relocates the write tier to .routekit/hooks.bak/write/
// (RELOCATABLE_TIERS in packages/mcp-rks/src/server/guardrails-audit.mjs).
const DEPLOYED = ".routekit/hooks/write/redirect-edit-to-governor.mjs";
const DEPLOYED_LOCATIONS = [DEPLOYED, ".routekit/hooks.bak/write/redirect-edit-to-governor.mjs"];
const HOOK_COPIES = [
  HOOK,
  DEPLOYED,
  "templates/generic/.routekit/hooks/write/redirect-edit-to-governor.mjs",
];
const SCOPE_ID = "backlog.feat.off-rail-ux.scoped-tool-passthrough";
const KEYLESS_ID = "backlog.design.key-aware-dispatcher-mode";
const GATED_SCOPE =
  "if (notAllowed.length === 0 && filePath && isFileInActiveScope(filePath)) process.exit(0);";
const GATED_KEYLESS =
  "if (notAllowed.length === 0 && filePath && isKeyless() && isKeylessNotesTarget(filePath)) process.exit(0);";
const UNGATED_SCOPE = "if (filePath && isFileInActiveScope(filePath)) process.exit(0);";
const UNGATED_KEYLESS = "if (filePath && isKeyless() && isKeylessNotesTarget(filePath)) process.exit(0);";

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

function entriesById(id) {
  return manifest.doneInCode.filter((e) => e && typeof e === "object" && e.id === id);
}

// Collect every { file, literal } pair under a node, nested included.
function literalPairs(node, out = []) {
  if (Array.isArray(node)) {
    for (const n of node) literalPairs(n, out);
    return out;
  }
  if (node && typeof node === "object") {
    if (typeof node.file === "string" && typeof node.literal === "string") {
      out.push({ file: node.file, literal: node.literal });
    }
    for (const v of Object.values(node)) literalPairs(v, out);
  }
  return out;
}

describe("done-in-code evidence redirect-edit gate literals", () => {
  it("scoped-tool-passthrough carries the full gated active-scope literal for the redirect-edit hook", () => {
    const hits = entriesById(SCOPE_ID);
    expect(hits.length).toBe(1);
    const hookLiterals = literalPairs(hits[0]).filter((p) => p.file === HOOK).map((p) => p.literal);
    expect(hookLiterals).toEqual([GATED_SCOPE]);
    expect(readRepo(HOOK).includes(GATED_SCOPE)).toBe(true);
  });

  it("key-aware-dispatcher-mode carries the full gated keyless-notes literal for the redirect-edit hook", () => {
    const hits = entriesById(KEYLESS_ID);
    expect(hits.length).toBe(1);
    const hookLiterals = literalPairs(hits[0]).filter((p) => p.file === HOOK).map((p) => p.literal);
    expect(hookLiterals).toEqual([GATED_KEYLESS]);
    expect(readRepo(HOOK).includes(GATED_KEYLESS)).toBe(true);
  });

  it("neither re-pinned entry loses an evidence item", () => {
    const scope = entriesById(SCOPE_ID);
    const keyless = entriesById(KEYLESS_ID);
    expect(scope.length).toBe(1);
    expect(keyless.length).toBe(1);
    expect(literalPairs(scope[0]).length).toBe(4);
    expect(literalPairs(keyless[0]).length).toBe(5);
  });

  it("every manifest evidence literal citing the redirect-edit hook is contained in it", () => {
    const text = readRepo(HOOK);
    const pairs = literalPairs(manifest.doneInCode).filter((p) => p.file === HOOK);
    const misses = pairs.filter((p) => !text.includes(p.literal)).map((p) => p.literal);
    expect(pairs.length).toBe(2);
    expect(misses).toEqual([]);
  });

  it("no manifest evidence literal is an ungated redirect-edit early-exit form", () => {
    const all = literalPairs(manifest.doneInCode);
    const ungated = all
      .filter((p) => p.literal === UNGATED_SCOPE || p.literal === UNGATED_KEYLESS)
      .map((p) => `${p.file}: ${p.literal}`);
    expect(all.length).toBeGreaterThan(0);
    expect(ungated).toEqual([]);
  });

  it("all three hook copies hold both gated early exits and neither ungated form", () => {
    // The deployed copy is checked at every location where it exists (live, relocated, or both),
    // and neither existing fails. The canonical copy is never substituted for it: HOOK is already
    // checked, so a canonical fallback would drop the deployed-copy check without a failure.
    const deployed = DEPLOYED_LOCATIONS.filter((rel) => fs.existsSync(path.join(REPO_ROOT, rel)));
    expect(deployed.length).toBeGreaterThan(0);
    const copies = HOOK_COPIES.flatMap((rel) => (rel === DEPLOYED ? deployed : [rel]));
    expect(copies.length).toBeGreaterThanOrEqual(3);
    const rows = copies.map((rel) => {
      const t = readRepo(rel);
      return {
        rel,
        gatedScope: t.includes(GATED_SCOPE),
        gatedKeyless: t.includes(GATED_KEYLESS),
        ungatedScope: t.includes(UNGATED_SCOPE),
        ungatedKeyless: t.includes(UNGATED_KEYLESS),
      };
    });
    expect(rows.length).toBe(copies.length);
    expect(rows).toEqual(
      copies.map((rel) => ({
        rel,
        gatedScope: true,
        gatedKeyless: true,
        ungatedScope: false,
        ungatedKeyless: false,
      })),
    );
  });
});
