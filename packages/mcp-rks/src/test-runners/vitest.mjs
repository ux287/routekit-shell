import fs from "fs";
import { parseVitestJsonReport } from "../exec/test-results.mjs";

/** vitest's own zero-selection message. */
export const VITEST_NO_TESTS_FOUND = /No test files found/;

const readReport = (reportPath) => {
  try {
    return reportPath && fs.existsSync(reportPath) ? fs.readFileSync(reportPath, "utf8") : null;
  } catch {
    return null;
  }
};

export default Object.freeze({
  id: "vitest",
  argvTokens: Object.freeze(["vitest", "vitest-runner.mjs"]),
  writesReport: true,
  collectionArgs({ builtin, reportPath }) {
    return builtin
      ? ["--json-output", reportPath]
      : ["--reporter=default", "--reporter=json", `--outputFile.json=${reportPath}`];
  },
  isZeroSelection(output) {
    return VITEST_NO_TESTS_FOUND.test(output);
  },
  collect({ reportPath, projectRoot }) {
    return parseVitestJsonReport(readReport(reportPath), projectRoot);
  },
});
