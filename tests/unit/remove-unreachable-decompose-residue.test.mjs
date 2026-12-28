// backlog.fix.remove-unreachable-decompose-residue-code — pins the retirement of the code residue
// that Build-time decomposition (backlog.feat.governor-state-machine-p3) left behind: the dispatch
// checkpoint kind build_decomposed_orphaned_tests, the telemetry constant REFINE_DECOMPOSE, and the
// dead formatWithFrontmatter import in refine.mjs. No test in this file spawns a subprocess.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DISPATCH_CONTRACT,
  DISPATCH_USAGE,
  validateDispatchConfig,
  parseFinalResult,
} from "../../packages/cli/src/cli/dispatch.js";
import { EventTypes } from "../../packages/telemetry/src/types.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RETIRED_KIND = "build_decomposed_orphaned_tests";
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git", ".rks"]);
const TEXT_EXT = /\.(m?js|cjs|jsx|ts|tsx|json|md|ya?ml)$/;

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP_DIRS.has(e.name)) return [];
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.isFile() ? [p] : [];
  });
}

const awaitingResult = (kind) => ({
  status: "awaiting_human",
  summary: "waiting",
  checkpoint: { id: "cp-1", kind, storyIds: ["backlog.x"], question: "proceed?", options: ["yes", "no"], recommendation: "yes" },
});

describe("remove unreachable decompose residue", () => {
  it("DISPATCH_CONTRACT names no retired K3 kind and says one of those four strings", () => {
    expect(DISPATCH_CONTRACT).not.toContain(RETIRED_KIND);
    expect(DISPATCH_CONTRACT).not.toContain("orphanedTests");
    expect(DISPATCH_CONTRACT).not.toContain("decomposition without orphaned tests");
    expect(DISPATCH_CONTRACT).not.toContain("one of those five strings");
    expect(DISPATCH_CONTRACT).toContain("one of those four strings");
  });

  it("DISPATCH_USAGE no longer lists build_decomposed_orphaned_tests", () => {
    // Positive control: the kinds list is still present in the help text.
    expect(DISPATCH_USAGE).toContain("governor_failed");
    expect(DISPATCH_USAGE).not.toContain(RETIRED_KIND);
  });

  it("build_decomposed_orphaned_tests occurs in no text source file under packages/", () => {
    const files = walk(path.join(ROOT, "packages")).filter((f) => TEXT_EXT.test(f));
    // Positive control: the scan reaches the file that used to carry the kind.
    expect(files.some((f) => f.endsWith(path.join("packages", "cli", "src", "cli", "dispatch.js")))).toBe(true);
    const hits = files.filter((f) => fs.readFileSync(f, "utf8").includes(RETIRED_KIND)).map((f) => path.relative(ROOT, f));
    expect(hits).toEqual([]);
  });

  it("validateDispatchConfig refuses reservedForUser naming the retired kind", () => {
    expect(validateDispatchConfig({ reservedForUser: [RETIRED_KIND] })).toMatchObject({ ok: false, reason: "invalid_dispatch_config" });
  });

  it("a checkpoint.kind of build_decomposed_orphaned_tests is a checkpoint contract violation", () => {
    // Positive control: the identical result shape with a live kind is accepted.
    expect(parseFinalResult(awaitingResult("build_tests_failed")).ok).toBe(true);
    const r = parseFinalResult(awaitingResult(RETIRED_KIND));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("checkpoint_contract_violation");
  });

  it("EventTypes carries no REFINE_DECOMPOSE and keeps the other REFINE_* keys unchanged", () => {
    expect(Object.keys(EventTypes)).not.toContain("REFINE_DECOMPOSE");
    expect(Object.values(EventTypes)).not.toContain("refine.decompose");
    expect(Object.keys(EventTypes).filter((k) => k.startsWith("REFINE_")).sort()).toEqual([
      "REFINE_COMPLETE",
      "REFINE_ITERATION_COMPLETE",
      "REFINE_ITERATION_START",
      "REFINE_START",
    ]);
    expect(EventTypes.REFINE_START).toBe("refine.start");
    expect(EventTypes.REFINE_COMPLETE).toBe("refine.complete");
    expect(EventTypes.REFINE_ITERATION_START).toBe("refine.iteration.start");
    expect(EventTypes.REFINE_ITERATION_COMPLETE).toBe("refine.iteration.complete");
  });

  it("refine.mjs imports exactly the six used dendron.mjs names and not formatWithFrontmatter", () => {
    const src = fs.readFileSync(path.join(ROOT, "packages", "mcp-rks", "src", "server", "refine.mjs"), "utf8");
    const m = /import\s*\{([^}]*)\}\s*from\s*"\.\.\/dendron\.mjs";/.exec(src);
    expect(m).not.toBeNull();
    const names = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    expect(names).toEqual(["parseFrontmatter", "updateField", "resolveNotesDir", "editNote", "writeNoteRaw", "ARCH_RESERVED_FIELDS"]);
    expect(src).not.toContain("formatWithFrontmatter");
  });
});
