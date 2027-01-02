/**
 * The read-classification.mjs copy-parity check that both parity witnesses call:
 * tests/unit/read-hook-nonexistent-path-create.test.mjs ("copy parity") and
 * tests/integration/harness-session-output-read-allowance.test.mjs ("read-classification.mjs — four-copy parity").
 *
 * Every copy is compared as a Buffer. Outside an off-rail session every copy must be byte-equal to canonical
 * (packages/hooks/lib/read-classification.mjs). During one (isOffRailSession: .routekit/hooks.bak and
 * .rks/active-scope.json both present) scripts/sync-hooks.mjs does not regenerate .routekit/hooks/ until
 * rks_guardrails_on's hook deploy, so the deployed copy must be byte-equal to HEAD's committed copy and to
 * nothing else (deployedEqualsCommitted, which throws on a failed git show and runs git with GIT_* stripped).
 * The shared and template copies must still equal canonical. A path that is not exactly one of
 * CLASSIFIER_COPIES throws, and a missing copy throws.
 * @see backlog.fix.classifier-parity-witnesses-tolerate-offrail-deployed-lag
 */
import fs from "node:fs";
import path from "node:path";
import { isOffRailSession, deployedEqualsCommitted } from "./off-rail-deployed-hooks.mjs";

export const CLASSIFIER_CANONICAL = "packages/hooks/lib/read-classification.mjs";
export const CLASSIFIER_DEPLOYED = ".routekit/hooks/lib/read-classification.mjs";
export const CLASSIFIER_COPIES = Object.freeze([
  "packages/mcp-rks/src/shared/read-classification.mjs",
  CLASSIFIER_DEPLOYED,
  "templates/generic/.routekit/hooks/lib/read-classification.mjs",
]);

/** CLASSIFIER_DEPLOYED relative to .routekit/hooks, the form deployedEqualsCommitted takes. */
const DEPLOYED_UNDER_HOOKS = "lib/read-classification.mjs";

/**
 * The compared copies that fail parity, in the order given; [] means parity holds.
 * @param {string} root project root (a git work tree while an off-rail session is live)
 * @param {readonly string[]} [copies] entries of CLASSIFIER_COPIES to compare (default: all three)
 * @returns {string[]}
 */
export function classifierCopyDrift(root, copies = CLASSIFIER_COPIES) {
  for (const rel of copies) {
    if (!CLASSIFIER_COPIES.includes(rel)) throw new Error(`not a read-classification.mjs copy: ${rel}`);
  }
  const canonical = fs.readFileSync(path.join(root, CLASSIFIER_CANONICAL));
  const offRail = isOffRailSession(root);
  return copies.filter((rel) => {
    if (rel === CLASSIFIER_DEPLOYED && offRail) return !deployedEqualsCommitted(root, DEPLOYED_UNDER_HOOKS);
    return !fs.readFileSync(path.join(root, rel)).equals(canonical);
  });
}
