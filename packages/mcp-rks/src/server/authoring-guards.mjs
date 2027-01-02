/**
 * Authoring-time guards (backlog.feat.plan-ready-runs-authoring-guards).
 *
 * A project lists, under .rks/project.json fullSuiteGate.authoringGuards, modules that check a story's
 * AUTHORED change before it is built. Each entry is { id, module }: module is a repo-relative path to an
 * ES module exporting checkAuthoredFiles({ files, readRepoFile }), which returns [{ file, message }], and
 * optionally scansPath(rel), which says whether the guard reads rel. `files` holds the story's targets as
 * they will be once built ({ path, content }); readRepoFile(rel) returns that content for a target, null
 * without reading for a target that could not be built or a path the content egress policy protects, and
 * the on-disk content, or null, for any other path. A target that could not be built (incomplete) is a
 * blocking authoring_guard_incomplete when some guard would read it: scansPath returns true, the module
 * exports no scansPath (fail closed), or the guard asked readRepoFile for it. No guard reads it: no issue.
 *
 * Each guard runs in its own child node process (spawnSync: the plan_ready gate is synchronous), bounded by
 * AUTHORING_GUARD_TIMEOUT_MS, so a guard that throws, hangs or prints garbage cannot affect the server.
 * Every such failure is a blocking issue: a guard that could not run never yields a pass. With no key,
 * nothing runs and nothing is reported.
 */
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

export const AUTHORING_GUARD_TIMEOUT_MS = 20000;

/** The content egress policy the child's readRepoFile consults (packages/mcp-rks/src/shared). It imports node built-ins and the import-free @routekit/rag/protected-paths leaf, resolved from its own directory. */
const EGRESS_MODULE_PATH = fileURLToPath(new URL("../shared/content-egress-policy.mjs", import.meta.url));

const AUTHORING_GUARD_INCOMPLETE_REASONS = {
  protected: "the content egress policy protects this path, so it was not opened",
  search_not_found: "an authored SEARCH block for it matches nowhere in the file as the story's earlier edits leave it",
  search_not_unique: "an authored SEARCH block for it matches more than once in the file as the story's earlier edits leave it, so the builder would refuse it",
  not_a_file: "the path exists but is not a regular file",
  no_authored_content: "it is absent on disk and the story has no authored create block for it",
};

const RUNNER_SOURCE = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
  "const { contentEgressDecision } = await import(pathToFileURL(input.egressModulePath).href);",
  "const byPath = new Map(input.files.map((f) => [f.path, f.content]));",
  "const incompletePaths = new Set(input.incomplete.map((e) => e.path));",
  "const unseen = new Set();",
  "const readRepoFile = (rel) => {",
  "  if (byPath.has(rel)) return byPath.get(rel);",
  "  if (incompletePaths.has(rel) || !contentEgressDecision(input.projectRoot, rel).allowed) { unseen.add(rel); return null; }",
  '  try { return fs.readFileSync(path.join(input.projectRoot, rel), "utf8"); } catch { return null; }',
  "};",
  "const mod = await import(pathToFileURL(input.modulePath).href);",
  'if (typeof mod.checkAuthoredFiles !== "function") throw new Error("the module exports no checkAuthoredFiles function");',
  "const findings = await mod.checkAuthoredFiles({ files: input.files, readRepoFile });",
  "for (const { path: rel } of input.incomplete) {",
  '  if (typeof mod.scansPath !== "function") { unseen.add(rel); continue; }',
  "  const scans = mod.scansPath(rel);",
  '  if (typeof scans !== "boolean") throw new Error("scansPath returned a non-boolean for " + rel);',
  "  if (scans) unseen.add(rel);",
  "}",
  "process.stdout.write(JSON.stringify({ findings, unseen: [...unseen] }));",
].join("\n");

/**
 * The guards .rks/project.json lists. { guards: [] } when the file or the key is absent; { guards: [],
 * misconfigured } when the file exists but cannot be read or parsed as JSON, or the key is present but
 * malformed. A corrupt or unreadable config is misconfigured, never "no guards": a guard that could not run
 * never yields a pass, so a broken project.json must not silently turn every guard off. The message names no
 * file content.
 */
export function resolveAuthoringGuards(projectRoot) {
  const configPath = path.join(projectRoot, ".rks", "project.json");
  if (!fs.existsSync(configPath)) return { guards: [] };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return { guards: [], misconfigured: ".rks/project.json exists but could not be read or parsed as JSON" };
  }
  const gate = parsed && typeof parsed === "object" ? parsed.fullSuiteGate : undefined;
  const raw = gate && typeof gate === "object" ? gate.authoringGuards : undefined;
  if (raw === undefined) return { guards: [] };
  if (!Array.isArray(raw)) return { guards: [], misconfigured: "fullSuiteGate.authoringGuards is not an array" };
  const guards = [];
  for (const [i, entry] of raw.entries()) {
    const id = entry && typeof entry === "object" ? entry.id : undefined;
    const mod = entry && typeof entry === "object" ? entry.module : undefined;
    if (typeof id !== "string" || id.trim() === "" || typeof mod !== "string" || mod.trim() === "") {
      return { guards: [], misconfigured: `fullSuiteGate.authoringGuards[${i}] needs a non-empty string id and module` };
    }
    if (path.isAbsolute(mod) || mod.split(/[\\/]/).includes("..")) {
      return { guards: [], misconfigured: `fullSuiteGate.authoringGuards[${i}].module must be a repo-relative path without "..": ${mod}` };
    }
    guards.push({ id, module: mod });
  }
  return { guards };
}

/**
 * Run every configured guard on `files` and return blocking issues. `incomplete` ([{ path, reason }]) lists the
 * targets that could not be built; each one some guard that ran to completion would read (its scansPath says so,
 * it has no scansPath, or it asked readRepoFile for it) is one authoring_guard_incomplete issue, as is a protected
 * path a guard asked for. `spawn` is injectable (spawnSync's signature) so tests can observe that nothing is
 * spawned when no guard is configured.
 */
export function runAuthoringGuards({ projectRoot, files, incomplete = [], spawn = spawnSync }) {
  const { guards, misconfigured } = resolveAuthoringGuards(projectRoot);
  if (misconfigured) {
    return [{
      check: "authoring_guard_misconfigured",
      file: ".rks/project.json",
      message: `Authoring guards are misconfigured: ${misconfigured}. No guard ran, so the story cannot be shown to pass them.`,
      suggestion: "Make .rks/project.json readable, valid JSON, with fullSuiteGate.authoringGuards an array of { id, module } with a repo-relative module path.",
    }];
  }
  const incompleteList = Array.isArray(incomplete) ? incomplete : [];
  const incompleteReason = new Map(incompleteList.map((e) => [e.path, e.reason]));
  const unseenByPath = new Map();
  const issues = [];
  for (const guard of guards) {
    const modulePath = path.resolve(projectRoot, guard.module);
    const fail = (detail) => issues.push({
      check: "authoring_guard_error",
      file: guard.module,
      guard: guard.id,
      message: `Authoring guard ${guard.id} (${guard.module}) did not run to completion: ${detail}. A guard that could not run never passes.`,
      suggestion: `Fix or restore ${guard.module} so it exports checkAuthoredFiles({ files, readRepoFile }) returning [{ file, message }], then re-run the check.`,
    });
    if (!fs.existsSync(modulePath)) {
      fail("the module file does not exist");
      continue;
    }
    const res = spawn(process.execPath, ["--input-type=module", "-e", RUNNER_SOURCE], {
      cwd: projectRoot,
      input: JSON.stringify({ projectRoot, modulePath, egressModulePath: EGRESS_MODULE_PATH, files, incomplete: incompleteList }),
      encoding: "utf8",
      timeout: AUTHORING_GUARD_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) {
      fail(String(res.error.message || res.error));
      continue;
    }
    if (res.status !== 0) {
      fail(`exit ${res.status ?? res.signal}: ${String(res.stderr || "").trim().slice(-500)}`);
      continue;
    }
    let findings;
    let unseen;
    try {
      ({ findings, unseen } = JSON.parse(res.stdout));
    } catch {
      fail("its output was not JSON");
      continue;
    }
    if (!Array.isArray(findings) || !findings.every((f) => f && typeof f.file === "string" && typeof f.message === "string")) {
      fail("its findings were not an array of { file, message }");
      continue;
    }
    if (!Array.isArray(unseen) || !unseen.every((p) => typeof p === "string")) {
      fail("its unseen list was not an array of paths");
      continue;
    }
    for (const p of unseen) {
      // The runner adds a path to unseen in exactly two cases: an incomplete target (its reason is in
      // incompleteReason), or a path readRepoFile refused because contentEgressDecision protects it. So a path
      // with no incomplete reason was refused as protected, and "protected" is its reason.
      const entry = unseenByPath.get(p) || { reason: incompleteReason.get(p) || "protected", guards: [] };
      if (!entry.guards.includes(guard.id)) entry.guards.push(guard.id);
      unseenByPath.set(p, entry);
    }
    for (const f of findings) {
      issues.push({
        check: "authoring_guard",
        file: f.file,
        guard: guard.id,
        message: `Authoring guard ${guard.id}: ${f.message}`,
        suggestion: `Amend the story so ${f.file} satisfies ${guard.id} (${guard.module}). The full-suite gate runs the matching test at ship and would halt on it.`,
      });
    }
  }
  const incompleteIssues = [...unseenByPath].map(([file, { reason, guards: ids }]) => ({
    check: "authoring_guard_incomplete",
    file,
    reason,
    guards: ids,
    message: `${file} is read by authoring guard(s) ${ids.join(", ")}, but the story's version of it could not be shown to them: ${AUTHORING_GUARD_INCOMPLETE_REASONS[reason] || reason}. A path a guard reads and did not see is not a pass.`,
    suggestion: `Make ${file} buildable from the story: copy each SEARCH verbatim from the file on disk, give an absent file an authored create block, or keep the change off protected paths. Then re-run the check.`,
  }));
  return incompleteIssues.concat(issues);
}
