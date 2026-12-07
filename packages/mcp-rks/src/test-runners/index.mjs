import path from "path";
import { UNAVAILABLE } from "../exec/test-results.mjs";
import pytest from "./pytest.mjs";
import vitest from "./vitest.mjs";
import jest from "./jest.mjs";
import exitCodeOnly from "./exit-code-only.mjs";
import junit, { resolveJunitReport, snapshotJunitReport } from "./junit.mjs";

/** Recognised runners, in no precedence order: the FIRST runner token in argv decides. */
export const RUNNER_ADAPTERS = Object.freeze([pytest, vitest, jest]);
export const EXIT_CODE_ONLY = exitCodeOnly;

/**
 * The generic JUnit XML adapter (backlog.feat.junit-xml-test-results). Selected only by the project
 * setting testResults.junitReport, never by argv: it is deliberately NOT in RUNNER_ADAPTERS, so
 * adapterFor, detectResultAdapter and resultCollectionArgs never pick it.
 */
export const JUNIT = junit;
export { resolveJunitReport, snapshotJunitReport };

/** The adapter for a resolved argv; the exit-code-only adapter when no runner token is found. */
export function adapterFor(cmd, args = []) {
  const tokens = [cmd, ...args].filter((t) => typeof t === "string").map((t) => path.basename(t));
  for (const t of tokens) {
    const hit = RUNNER_ADAPTERS.find((a) => a.argvTokens.includes(t));
    if (hit) return hit;
  }
  return EXIT_CODE_ONLY;
}

/** The runner id a testResults record carries for an adapter object: "pytest" | "vitest" | "jest" | null. */
export function runnerIdOf(adapter) {
  return adapter && adapter !== EXIT_CODE_ONLY ? adapter.id : null;
}

/** "pytest" | "vitest" | "jest" | null — unchanged contract, moved from exec/test-results.mjs. */
export function detectResultAdapter(cmd, args = []) {
  return runnerIdOf(adapterFor(cmd, args));
}

/** The collection argv for an adapter id — unchanged contract, moved from exec/test-results.mjs. */
export function resultCollectionArgs(id, { builtin, reportPath } = {}) {
  const adapter = RUNNER_ADAPTERS.find((a) => a.id === id);
  return adapter ? adapter.collectionArgs({ builtin, reportPath }) : [];
}

const LIST_KEYS = ["passed", "failed", "error", "failing", "xfailed", "xpassed", "skipped"];

/**
 * The one shape every collected testResults record has. An own `runner` key on the record wins,
 * including an explicit null (the exit-code-only adapter's); the second argument fills it only
 * when the record has no runner key. A record that is not an object, or is unavailable without
 * a reason, is reported as `result_malformed`: that is what was observed, not a report lookup.
 */
export function normalizeResult(raw, runner = null) {
  if (!raw || typeof raw !== "object") return { ...UNAVAILABLE("result_malformed"), runner };
  const ownRunner = "runner" in raw ? raw.runner : runner;
  if (raw.available !== true) {
    const reason = typeof raw.reason === "string" && raw.reason !== "" ? raw.reason : "result_malformed";
    return { ...UNAVAILABLE(reason), ...raw, available: false, reason, runner: ownRunner };
  }
  const out = { ...raw, runner: ownRunner };
  for (const k of LIST_KEYS) out[k] = Array.isArray(raw[k]) ? raw[k] : [];
  out.skippedCount = Number.isFinite(raw.skippedCount) ? raw.skippedCount : out.skipped.length;
  out.deselectedCount = Number.isFinite(raw.deselectedCount) ? raw.deselectedCount : 0;
  return out;
}
