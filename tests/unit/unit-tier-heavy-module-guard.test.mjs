// Runtime tests for the unit-tier heavy-module guard (backlog.fix.unit-tier-heavy-module-guard).
// This file deliberately has NO vi.mock of its own and never imports the guard module, so the
// stubs it observes can only come from the unit tier's setupFiles registration, not from an
// import side effect of this file. No subprocess runs; the only directory created is one
// fs.mkdtempSync under os.tmpdir(), removed in a finally block.
import { describe, it, expect, beforeAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRagPaths } from "../../packages/cli/src/rag/config.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GUARD_PATH = "tests/_helpers/" + "unit-heavy-module-guard.mjs";

let unitConfig;
let lance;
let xenova;
let ragContext;

beforeAll(async () => {
  unitConfig = (await import("../../vitest.config.unit.mjs")).default;
  // packages/rag/src/embedding-pipeline.mjs reads the embeddings mode once, at import. Stub mode is
  // pinned while this file's planner.mjs graph is imported, so embedding-pipeline.mjs never calls
  // pipeline, even if it received the real @xenova/transformers package; the env is restored right
  // after. tests/setup.mjs and the guard import nothing that loads embedding-pipeline.mjs earlier.
  vi.stubEnv("ROUTEKIT_RAG_EMBEDDINGS_MODE", "stub");
  vi.stubEnv("RKS_RAG_EMBEDDINGS_MODE", "stub");
  try {
    await import("../../packages/mcp-rks/src/server/planner.mjs");
    ragContext = await import("../../packages/mcp-rks/src/rag-context.mjs");
  } finally {
    vi.unstubAllEnvs();
  }
  lance = await import("@lancedb/lancedb");
  xenova = await import("@xenova/transformers");
}, 60_000);

async function failureOf(call) {
  try {
    await call();
  } catch (err) {
    return err;
  }
  return null;
}

describe("unit-tier heavy-module guard registration", () => {
  it("the unit tier merged setupFiles is tests/setup.mjs then the guard", () => {
    expect(unitConfig.test?.setupFiles).toEqual(["tests/setup.mjs", GUARD_PATH]);
  });

  it("the setupFiles line carries an OVERRIDE-REASON comment on the line above", () => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, "vitest.config.unit.mjs"), "utf8").split("\n");
    const at = lines.flatMap((line, i) => (/^\s*setupFiles\s*:/.test(line) ? [i] : []));
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThan(0);
    const above = lines[at[0] - 1];
    const m = above.match(/^\s*\/\/\s*OVERRIDE-REASON:\s*(\S.*)$/);
    expect(m, above).not.toBeNull();
    expect(m[1].trim().length).toBeGreaterThan(5);
  });

  it("the pre-refactor unit fixture pins setupFiles to tests/setup.mjs then the guard", () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "tests/fixtures/vitest-config-pre-refactor.unit.json"), "utf8"),
    );
    expect(Object.keys(fixture)).toContain("setupFiles");
    expect(fixture.setupFiles).toEqual(["tests/setup.mjs", GUARD_PATH]);
  });
});

describe("unit-tier heavy-module guard stubs", () => {
  it("importing server/planner.mjs resolves both heavy packages to mock functions", async () => {
    expect(vi.isMockFunction(lance.connect)).toBe(true);
    expect(vi.isMockFunction(xenova.pipeline)).toBe(true);
    // The registry check above does not show which connect instance rag-context.mjs (static connect
    // import) received. Drive rag-context.mjs's own code into connect: with an existing db
    // directory, getCodeSnippets calls connect, and each failure is caught and warned inside
    // rag-context.mjs. Embeddings were imported in stub mode, so embedding-pipeline.mjs never calls
    // pipeline: this test proves the connect side only, and asserts that pipeline is never called.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unit-tier-guard-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const dbPath = getRagPaths(tmp).unified;
      fs.mkdirSync(dbPath, { recursive: true });
      const snippets = await ragContext.getCodeSnippets(tmp, "src/unit-tier-guard-target.mjs", "unitTierGuardQuery");
      expect(snippets).toEqual([]);
      expect(lance.connect.mock.calls).toEqual([[dbPath], [dbPath], [dbPath]]);
      expect(lance.connect.mock.results.map((r) => [r.type, r.value?.code])).toEqual([
        ["throw", "UNIT_TIER_HEAVY_MODULE"],
        ["throw", "UNIT_TIER_HEAVY_MODULE"],
        ["throw", "UNIT_TIER_HEAVY_MODULE"],
      ]);
      expect(xenova.pipeline).not.toHaveBeenCalled();
      const warned = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(warned).toContain("UNIT_TIER_HEAVY_MODULE: @lancedb/lancedb.connect");
    } finally {
      warn.mockRestore();
      error.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the stubbed lancedb connect throws UNIT_TIER_HEAVY_MODULE naming package, function and opt-out", async () => {
    expect(vi.isMockFunction(lance.connect)).toBe(true);
    const err = await failureOf(() => lance.connect(path.join(os.tmpdir(), "unit-tier-guard-never-created.lancedb")));
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("UNIT_TIER_HEAVY_MODULE");
    for (const needle of ["@lancedb/lancedb", "connect", "vi.unmock", "UNIT_TIER_HEAVY_MODULE_OPT_OUTS"]) {
      expect(err.message, needle).toContain(needle);
    }
  });

  it("the stubbed transformers pipeline throws UNIT_TIER_HEAVY_MODULE naming package, function and opt-out", async () => {
    expect(vi.isMockFunction(xenova.pipeline)).toBe(true);
    const err = await failureOf(() => xenova.pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2"));
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("UNIT_TIER_HEAVY_MODULE");
    for (const needle of ["@xenova/transformers", "pipeline", "vi.unmock", "UNIT_TIER_HEAVY_MODULE_OPT_OUTS"]) {
      expect(err.message, needle).toContain(needle);
    }
  });

  it("the stubbed onnxruntime-node InferenceSession.create throws UNIT_TIER_HEAVY_MODULE naming package and function and stating no opt-out exists", async () => {
    const ort = await import("onnxruntime-node");
    expect(vi.isMockFunction(ort.InferenceSession.create)).toBe(true);
    expect(vi.isMockFunction(ort.Tensor)).toBe(true);
    const err = await failureOf(() => ort.InferenceSession.create(path.join(os.tmpdir(), "unit-tier-guard-never-created.onnx")));
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("UNIT_TIER_HEAVY_MODULE");
    for (const needle of ["onnxruntime-node", "InferenceSession.create", "No opt-out exists"]) {
      expect(err.message, needle).toContain(needle);
    }
    expect(err.message).not.toContain("vi.unmock");
    expect(err.message).not.toContain("UNIT_TIER_HEAVY_MODULE_OPT_OUTS");
  });

  it("the stubbed onnxruntime-node Tensor throws UNIT_TIER_HEAVY_MODULE when constructed with new", async () => {
    const ort = await import("onnxruntime-node");
    expect(vi.isMockFunction(ort.Tensor)).toBe(true);
    let err = null;
    try {
      new ort.Tensor("float32", new Float32Array([1]), [1]);
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect(err.code).toBe("UNIT_TIER_HEAVY_MODULE");
    for (const needle of ["onnxruntime-node", "Tensor", "No opt-out exists"]) {
      expect(err.message, needle).toContain(needle);
    }
    expect(err.message).not.toContain("vi.unmock");
    expect(err.message).not.toContain("UNIT_TIER_HEAVY_MODULE_OPT_OUTS");
  });
});
