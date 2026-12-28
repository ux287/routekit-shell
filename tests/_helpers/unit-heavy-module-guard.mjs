// Unit-tier setup guard (backlog.fix.unit-tier-heavy-module-guard).
// Registered in vitest.config.unit.mjs setupFiles. Keeps the real @xenova/transformers
// (and through it onnxruntime-node) and @lancedb/lancedb out of every unit-tier test file, and
// stubs onnxruntime-node itself, so a direct import of it from a unit-tier module gets the stub.
// A test that is ABOUT @xenova/transformers or @lancedb/lancedb opts out with a top-level
// vi.unmock('<package>') AND an entry in UNIT_TIER_HEAVY_MODULE_OPT_OUTS below. onnxruntime-node
// has no opt-out: the unit-tier opt-out scan flags every escape of it in every file, listed files
// included, so a test that needs it stubs it in its own file with a stub factory.
import { vi } from "vitest";

export const UNIT_TIER_HEAVY_MODULE = "UNIT_TIER_HEAVY_MODULE";

export const UNIT_TIER_HEAVY_MODULE_OPT_OUTS = Object.freeze([
  "tests/unit/rag-embed-lock-cli.test.mjs",
  "tests/unit/rag-init-reset.test.mjs",
]);

const { refuse, refuseWithoutOptOut } = vi.hoisted(() => {
  const coded = (message) => {
    const err = new Error(message);
    err.code = "UNIT_TIER_HEAVY_MODULE";
    return err;
  };
  // Every stub implementation is a function expression, not an arrow, so it is constructible and
  // constructing it with new throws this coded error itself, whatever wrapper the mock adds.
  return {
    refuse: (pkg, fn) =>
      function refused() {
        throw coded(
          `UNIT_TIER_HEAVY_MODULE: ${pkg}.${fn} was called in the unit tier. ` +
            `Mock it in this test file, or, if the test is about ${pkg}, add a top-level ` +
            `vi.unmock("${pkg}") and list the file in UNIT_TIER_HEAVY_MODULE_OPT_OUTS ` +
            `(tests/_helpers/unit-heavy-module-guard.mjs).`,
        );
      },
    refuseWithoutOptOut: (pkg, fn) =>
      function refused() {
        throw coded(
          `UNIT_TIER_HEAVY_MODULE: ${pkg}.${fn} was called in the unit tier. ` +
            `No opt-out exists for ${pkg}: the unit-tier opt-out scan flags every escape of it in ` +
            `every file. Stub it in this test file with a stub factory ` +
            `(tests/_helpers/unit-heavy-module-guard.mjs).`,
        );
      },
  };
});

vi.mock("@xenova/transformers", () => ({
  pipeline: vi.fn(refuse("@xenova/transformers", "pipeline")),
  env: {},
}));

vi.mock("@lancedb/lancedb", () => ({
  connect: vi.fn(refuse("@lancedb/lancedb", "connect")),
}));

vi.mock("onnxruntime-node", () => ({
  InferenceSession: { create: vi.fn(refuseWithoutOptOut("onnxruntime-node", "InferenceSession.create")) },
  Tensor: vi.fn(refuseWithoutOptOut("onnxruntime-node", "Tensor")),
  env: {},
}));
