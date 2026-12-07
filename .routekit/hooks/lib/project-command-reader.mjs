/**
 * Read-only project command reader for the child hooks and the test runner detector.
 * backlog.fix.test-runner-detector-import-guard — split out of project-test-command.mjs so a
 * caller that only reads .rks/project.json does not load child_process.
 *
 * Hooks may not import @routekit/mcp-rks (backlog.fix.child-hook-dependency-vendoring).
 * Imports fs and path ONLY. Project-level ONLY: reads <projectDir>/.rks/project.json.
 */
import fs from "fs";
import path from "path";

/** The project-level keys that share the { cmd, args } shape (A1, A2). */
export const PROJECT_COMMAND_KEYS = Object.freeze(["testCommand", "commitTestCommand"]);

/**
 * Never throws. Reads ONE key of PROJECT_COMMAND_KEYS. Returns { command, ignored, fileLevel }:
 *   command   - { cmd, args } (cmd verbatim, args copied) or null.
 *   ignored   - null when nothing was declared (ENOENT, or the key is absent) or when accepted;
 *               otherwise { reason, cmd? }: "unreadable" (I/O error other than ENOENT) or
 *               "malformed" (bad JSON, non-object top level, wrong-shaped key/cmd/args).
 *   fileLevel - true when the failure is the whole file (I/O error, bad JSON, non-object top
 *               level), so NO key in it could be read; false otherwise.
 */
export function readProjectCommand(projectDir, key) {
  const none = (ignored, fileLevel = false) => ({ command: null, ignored, fileLevel });
  try {
    if (!PROJECT_COMMAND_KEYS.includes(key)) return none({ reason: "malformed" });
    let text;
    try {
      text = fs.readFileSync(path.join(projectDir, ".rks", "project.json"), "utf8");
    } catch (err) {
      return err && err.code === "ENOENT" ? none(null) : none({ reason: "unreadable" }, true);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return none({ reason: "malformed" }, true);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return none({ reason: "malformed" }, true);
    const tc = parsed[key];
    if (tc === undefined) return none(null);
    if (!tc || typeof tc !== "object" || Array.isArray(tc)) return none({ reason: "malformed" });
    if (typeof tc.cmd !== "string" || !tc.cmd.trim()) return none({ reason: "malformed" });
    const first = tc.cmd.trim().split(/\s+/)[0];
    if (tc.args !== undefined && (!Array.isArray(tc.args) || !tc.args.every((a) => typeof a === "string"))) {
      return none({ reason: "malformed", cmd: first });
    }
    return { command: { cmd: tc.cmd, args: Array.isArray(tc.args) ? [...tc.args] : [] }, ignored: null, fileLevel: false };
  } catch {
    return none({ reason: "unreadable" }, true);
  }
}
