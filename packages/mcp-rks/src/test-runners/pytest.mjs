import { parsePytestSummary } from "../exec/test-results.mjs";

/** pytest: -rA short summary from captured output; empty runs are decided by the proven-empty rule. */
export default Object.freeze({
  id: "pytest",
  argvTokens: Object.freeze(["pytest", "py.test"]),
  writesReport: false,
  collectionArgs() {
    return ["-rA", "--color=no"];
  },
  isZeroSelection() {
    return false;
  },
  collect({ output }) {
    return parsePytestSummary(output);
  },
});
