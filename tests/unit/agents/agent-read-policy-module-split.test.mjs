// CREATE FILE: tests/unit/agents/agent-read-policy-module-split.test.mjs
// backlog.fix.agent-read-tools-honor-read-policy AC14: the .env* floor lives in the guarded leaf module
// packages/rag/src/dotenv-family.mjs, so packages/rag/src/tools.mjs stays within the unit tier's
// large-module threshold (tests/unit/unit-tier-purity.test.mjs) without loosening it.
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as family from "../../../packages/rag/src/dotenv-family.mjs";
import * as tools from "../../../packages/rag/src/tools.mjs";
import { GUARD_PATHS, isGuardPath } from "../../../packages/mcp-rks/src/shared/guard-surface.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FAMILY = "packages/rag/src/dotenv-family.mjs";
const TOOLS = "packages/rag/src/tools.mjs";
const RESET_WITNESSES = ["tests/unit/rag-embed-code-stale.test.mjs", "tests/unit/rag-init-reset.test.mjs"];

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

// Static import and re-export specifiers, in source order; a specifier's node: prefix is dropped.
function importSpecifiers(src) {
  const found = [];
  const forms = [
    /^\s*import\s[^;]*?\bfrom\s*["']([^"']+)["']/gm,
    /^\s*import\s*["']([^"']+)["']/gm,
    /^\s*export\s[^;]*?\bfrom\s*["']([^"']+)["']/gm,
  ];
  for (const form of forms) {
    for (const m of src.matchAll(form)) found.push(m[1].replace(/^node:/, ""));
  }
  return found;
}

describe("dotenv-family leaf module", () => {
  it("defines isDotenvFamilyPath and hasDotenvSegment and imports only path and fs", () => {
    const src = readRepo(FAMILY);
    expect(typeof family.isDotenvFamilyPath).toBe("function");
    expect(typeof family.hasDotenvSegment).toBe("function");
    expect(src).toMatch(/export function isDotenvFamilyPath\(/);
    expect(src).toMatch(/export function hasDotenvSegment\(/);
    expect([...new Set(importSpecifiers(src))].sort()).toEqual(["fs", "path"]);
    expect(src).not.toMatch(/\bimport\s*\(/);
    expect(src).not.toMatch(/\brequire\s*\(/);
    expect(family.hasDotenvSegment("sub/.ENV.d/x.txt")).toBe(true);
    expect(family.hasDotenvSegment("config/environment.js")).toBe(false);
  });

  it("tools.mjs imports the floor from ./dotenv-family.mjs and re-exports the same isDotenvFamilyPath", () => {
    const src = readRepo(TOOLS);
    expect(importSpecifiers(src)).toContain("./dotenv-family.mjs");
    expect(tools.isDotenvFamilyPath).toBe(family.isDotenvFamilyPath);
    expect(src).not.toMatch(/function\s+isDotenvFamilyPath\s*\(/);
    expect(src).not.toMatch(/function\s+hasDotenvSegment\s*\(/);
  });
});

describe("unit-tier large-module guard", () => {
  it("tools.mjs is at most 1000 lines as unit-tier-purity counts them, and the threshold is unchanged", () => {
    const loc = readRepo(TOOLS).split("\n").length;
    expect(loc).toBeLessThanOrEqual(1000);
    expect(readRepo("tests/unit/unit-tier-purity.test.mjs")).toContain("const LARGE_MODULE_LOC_THRESHOLD = 1000;");
  });

  it("the two reset witnesses that import tools.mjs carry no timeout opt-out comment", () => {
    const sources = RESET_WITNESSES.map((rel) => ({ rel, src: readRepo(rel) }));
    const importing = sources.filter((s) => s.src.includes("rag/src/tools.mjs")).map((s) => s.rel);
    const optedOut = sources.filter((s) => s.src.includes("// timeout-opt-out:")).map((s) => s.rel);
    expect(importing).toEqual(RESET_WITNESSES);
    expect(optedOut).toEqual([]);
  });
});

describe("guard surface", () => {
  it("dotenv-family.mjs is in GUARD_PATHS and is a guard, and the rag guard entries beside it are kept", () => {
    expect(GUARD_PATHS).toContain(FAMILY);
    expect(isGuardPath(FAMILY)).toBe(true);
    const kept = ["packages/rag/src/tools.mjs", "packages/rag/src/protected-paths.mjs", "packages/rag/src/embed.mjs"];
    expect(kept.filter((p) => !GUARD_PATHS.includes(p))).toEqual([]);
  });
});
