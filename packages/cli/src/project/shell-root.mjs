import fs from "node:fs";
import path from "node:path";

// backlog.feat.every-child-dispatcher-rules-in-claude-rules — content-based rks shell detection in
// the project layer, so packages/cli/src/project/ never imports from ../cli/. dispatch.js
// re-exports SHELL_MARKER_REL and isRksShellRoot from here with unchanged results.

/** Relative path of the file whose package name identifies an rks shell checkout. */
export const SHELL_MARKER_REL = path.join("packages", "mcp-rks", "package.json");

/** The reason reported when an rks Dispatcher rules or root CLAUDE.md step skips an rks shell checkout. */
export const RKS_SHELL_NOT_APPLICABLE_REASON = "not applicable: this project is the rks shell itself";

/**
 * True when `root` is an rks shell checkout: it holds packages/mcp-rks/package.json
 * whose name is "@routekit/mcp-rks". Content-based, so it recognises any shell
 * checkout, not only the invoking one.
 */
export function isRksShellRoot(root) {
  if (!root) return false;
  let value;
  try {
    value = JSON.parse(fs.readFileSync(path.join(root, SHELL_MARKER_REL), "utf8"));
  } catch {
    return false;
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) && value.name === "@routekit/mcp-rks";
}
