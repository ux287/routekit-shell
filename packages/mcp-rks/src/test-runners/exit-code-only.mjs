import { UNAVAILABLE } from "../exec/test-results.mjs";
import { VITEST_NO_TESTS_FOUND } from "./vitest.mjs";

/** No recognised runner: verdict by exit code; per-test results are never observed. */
export default Object.freeze({
  id: "exit-code-only",
  argvTokens: Object.freeze([]),
  writesReport: false,
  collectionArgs() {
    return [];
  },
  // Today's behaviour for an unrecognised command (it may wrap vitest).
  isZeroSelection(output) {
    return VITEST_NO_TESTS_FOUND.test(output);
  },
  collect() {
    return { ...UNAVAILABLE("runner_not_recognized"), runner: null };
  },
});
