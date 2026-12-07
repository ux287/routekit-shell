import fs from "fs";
import { parseJestJsonReport } from "../exec/test-results.mjs";

/** jest's zero-selection message at the start of a line (jest 29.7.0 and 30.5.2). */
export const JEST_NO_TESTS_FOUND = /^\s*No tests found(?:, exiting with code \d+| related to files changed)/m;

const readReport = (reportPath) => {
  try {
    return reportPath && fs.existsSync(reportPath) ? fs.readFileSync(reportPath, "utf8") : null;
  } catch {
    return null;
  }
};

export default Object.freeze({
  id: "jest",
  argvTokens: Object.freeze(["jest"]),
  writesReport: true,
  collectionArgs({ reportPath }) {
    return ["--json", `--outputFile=${reportPath}`];
  },
  isZeroSelection(output) {
    return JEST_NO_TESTS_FOUND.test(output);
  },
  collect({ reportPath, projectRoot }) {
    return parseJestJsonReport(readReport(reportPath), projectRoot);
  },
});
