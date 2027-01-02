/**
 * backlog.feat.offrail-command-rail — the story-derived off-rail command scope and its runner.
 *
 * rks_guardrails_off derives the commands a session may run from the story (vitest on testFiles by
 * tier config, sync-hooks, an ARCH-reviewed `## Off-rail Commands` section) and records them in
 * .rks/active-scope.json. rks_offrail_run runs only those, here in the server: no shell, the server's
 * own node binary, an environment built from nothing (so the CLAUDE_ENV_FILE script never runs ahead
 * of them), bounded output. Anything undeclared is refused; the fix is to amend the story.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactStringSecretsOnly } from "@routekit/telemetry/redact";
import { partitionByConfigAllTiers } from "../exec/command-runner.mjs";
import { resolveScratchpadOutput, writeNew, createPrivateHome, removePrivateHome, privateHomeXdg, OffRailGitReadError } from "./offrail-git-read.mjs";
import { loadStoryTestFiles } from "./story-test-files.mjs";

export const COMMANDS_HEADING = "## Off-rail Commands";
export const ARCH_GUIDANCE_HEADING = /^## ARCH Guidance[ \t]*$/;
export const RUN_TIMEOUT_MS = 300000;
export const INLINE_STREAM_CAP_BYTES = 32 * 1024;
export const OUTPUT_FILE_CAP_BYTES = 16 * 1024 * 1024;
export const MAX_EXTRA_ARGS = 64;
export const MAX_ARG_LENGTH = 4096;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const VITEST_ENTRY = "node_modules/vitest/vitest.mjs";
const SYNC_HOOKS_SCRIPT = "scripts/sync-hooks.mjs";
/** Name prefix of the private per-run HOME directory under the OS temp dir. */
export const RUN_HOME_PREFIX = "rks-offrail-run-home-";
/** Test files must live under one of these (the root isScopedRunnableTestPath uses). */
export const TEST_ROOTS = Object.freeze(["tests/"]);
const ANSI_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;

export class CommandScopeError extends Error {
  constructor(reason, message, extra = {}) {
    super(message);
    this.reason = reason;
    Object.assign(this, extra);
  }
}

/**
 * The whole environment of every scoped command. Nothing is inherited. HOME is the run's private
 * HOME (createPrivateHome: a new 0700 directory, removed after the run), never the shared temp dir,
 * so no child (node, npm, npx, git) reads a dotfile planted in /tmp. TMPDIR and the XDG base
 * directories are inside it.
 */
export function fixedCommandEnv(home, execPath = process.execPath) {
  if (typeof home !== "string" || !path.isAbsolute(home)) {
    throw new CommandScopeError("private_home_required", "fixedCommandEnv needs the absolute path of the run's private HOME (createPrivateHome); nothing was run.");
  }
  return {
    PATH: [path.dirname(execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: home,
    TMPDIR: path.join(home, "tmp"),
    ...privateHomeXdg(home),
    LC_ALL: "C",
    // No CI key: the preview's full-suite gate runs without it, so a test that branches on CI takes the same
    // branch here as there. The refusal CI gave vitest (a focused .only test fails the run) is kept by
    // plannedRuns passing --no-allowOnly (backlog.fix.offrail-run-env-matches-ship-gate-ci).
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function within(p, dir) {
  return p === dir || p.startsWith(dir + path.sep);
}

/** A repo-relative path to an existing regular file inside the root, or a reason it is not. */
export function scriptPathProblem(projectRoot, rel) {
  if (typeof rel !== "string" || rel === "") return "not a non-empty string";
  if (rel.startsWith("-")) return "starts with '-'";
  if (path.isAbsolute(rel)) return "absolute path";
  if (rel.split(/[\\/]/).includes("..")) return "holds a '..' segment";
  if (/[*?[]/.test(rel)) return "holds a wildcard";
  try {
    const real = fs.realpathSync(path.join(projectRoot, rel));
    if (!within(real, fs.realpathSync(projectRoot))) return "resolves outside the project root";
    if (!fs.statSync(real).isFile()) return "not a regular file";
  } catch {
    return "does not exist";
  }
  return null;
}

/** Shape only, at rks_guardrails_off: Build usually creates the test files after the session opens. */
export function testFileShapeProblem(rel) {
  if (typeof rel !== "string" || rel === "") return "not a non-empty string";
  if (rel.startsWith("-")) return "starts with '-'";
  if (path.isAbsolute(rel)) return "absolute path";
  if (rel.split(/[\\/]/).includes("..")) return "holds a '..' segment";
  if (/[*?[]/.test(rel)) return "holds a wildcard";
  if (!TEST_ROOTS.some((r) => rel.startsWith(r))) return `not under a test root (${TEST_ROOTS.join(", ")})`;
  return null;
}

/** At run time, before any spawn: an existing regular file, not a symlink, real path inside the root. */
export function testFileRuntimeProblem(projectRoot, rel) {
  const shape = testFileShapeProblem(rel);
  if (shape) return shape;
  const abs = path.join(projectRoot, rel);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return "does not exist";
  }
  if (st.isSymbolicLink()) return "is a symlink";
  if (!st.isFile()) return "not a regular file";
  try {
    if (!within(fs.realpathSync(abs), fs.realpathSync(projectRoot))) return "resolves outside the project root";
  } catch {
    return "does not exist";
  }
  return null;
}

/**
 * One declared `## Off-rail Commands` entry: null when valid, else the reason. Exported so
 * backlog.feat.project-declared-command-rail reuses these rules instead of copying them.
 */
export function declaredCommandProblem(projectRoot, entry, reservedIds = new Set()) {
  if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !ID_RE.test(entry.id)) return "id must match ^[a-z0-9][a-z0-9-]{0,47}$";
  if (reservedIds.has(entry.id)) return "duplicate or derived id";
  if (!Array.isArray(entry.argv) || entry.argv[0] !== "node") return "argv[0] must be 'node'";
  const problem = scriptPathProblem(projectRoot, entry.argv[1]);
  if (problem) return `argv[1]: ${problem}`;
  const extra = entry.argv.slice(2);
  if (extra.length > MAX_EXTRA_ARGS) return `more than ${MAX_EXTRA_ARGS} arguments`;
  if (extra.some((a) => typeof a !== "string" || a.length > MAX_ARG_LENGTH || a.includes("\0"))) return "an argument is not a string, too long, or holds NUL";
  return null;
}

/** The `## Off-rail Commands` json block from the reviewable body (before the last ARCH Guidance). */
export function parseDeclaredCommands(body) {
  const lines = String(body ?? "").split("\n");
  let lastArch = -1;
  lines.forEach((l, i) => { if (ARCH_GUIDANCE_HEADING.test(l)) lastArch = i; });
  const headings = lines.map((l, i) => (l.trimEnd() === COMMANDS_HEADING ? i : -1)).filter((i) => i >= 0);
  if (headings.length === 0) return { entries: [], invalid: [] };
  if (headings.length > 1) return { entries: [], invalid: [{ entry: COMMANDS_HEADING, reason: "more than one section" }] };
  const start = headings[0];
  if (lastArch !== -1 && start > lastArch) return { entries: [], invalid: [{ entry: COMMANDS_HEADING, reason: "section is after the last ## ARCH Guidance" }] };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^#{1,2} /.test(lines[i])) { end = i; break; }
  const section = lines.slice(start + 1, end).join("\n");
  // The fence is built from parts so this source holds no literal three-backtick sequence.
  const fence = "`".repeat(3);
  const blockRe = new RegExp("^" + fence + "json[ \\t]*\\n([\\s\\S]*?)^" + fence + "[ \\t]*$", "gm");
  const blocks = [...section.matchAll(blockRe)];
  if (blocks.length !== 1) return { entries: [], invalid: [{ entry: COMMANDS_HEADING, reason: "needs exactly one json block" }] };
  try {
    const parsed = JSON.parse(blocks[0][1]);
    if (!Array.isArray(parsed)) return { entries: [], invalid: [{ entry: COMMANDS_HEADING, reason: "json is not an array" }] };
    return { entries: parsed, invalid: [] };
  } catch (err) {
    return { entries: [], invalid: [{ entry: COMMANDS_HEADING, reason: `malformed json: ${err.message}` }] };
  }
}

/** Derive { commands, unavailable, invalid } for a story. invalid non-empty => refuse guardrailsOff. */
export function deriveCommandScope(projectRoot, problemId, { storyBody = "", loadTestFiles = loadStoryTestFiles } = {}) {
  const commands = [];
  const unavailable = [];
  const invalid = [];
  const testFiles = [...(loadTestFiles(projectRoot, problemId) ?? [])];
  for (const p of testFiles) {
    const problem = testFileShapeProblem(p);
    if (problem) invalid.push({ entry: p, reason: `testFiles: ${problem}` });
  }
  if (invalid.length === 0 && testFiles.length > 0) {
    if (scriptPathProblem(projectRoot, VITEST_ENTRY)) {
      unavailable.push({ id: "vitest", reason: `${VITEST_ENTRY} is not an existing file inside the project` });
    } else {
      // The frozen list. The vitest argv and the tier partition are built at run time (plannedRuns).
      commands.push({ id: "vitest", source: "testFiles", testFiles });
    }
  }
  if (!scriptPathProblem(projectRoot, SYNC_HOOKS_SCRIPT) && packageScript(projectRoot, "sync-hooks") === `node ${SYNC_HOOKS_SCRIPT}`) {
    commands.push({ id: "sync-hooks", source: "sync-hooks", argv: ["node", SYNC_HOOKS_SCRIPT] });
  }
  const declared = parseDeclaredCommands(storyBody);
  invalid.push(...declared.invalid);
  const ids = new Set(commands.map((c) => c.id));
  for (const d of declared.entries) {
    const problem = declaredCommandProblem(projectRoot, d, ids);
    if (problem) {
      invalid.push({ entry: d, reason: problem });
      continue;
    }
    ids.add(d.id);
    commands.push({ id: d.id, source: "story", argv: [...d.argv] });
  }
  return { commands, unavailable, invalid };
}

function packageScript(projectRoot, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"))?.scripts?.[name] ?? null;
  } catch {
    return null;
  }
}

export function commandScopeDigest(commands) {
  return crypto.createHash("sha256").update(JSON.stringify(commands ?? [])).digest("hex");
}

/** Mask the FULL capture, before any cap or write. Unmasked bytes never leave this module. */
function maskCapture(buf) {
  const text = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf ?? "");
  return Buffer.from(redactStringSecretsOnly(text.replace(ANSI_RE, "")), "utf8");
}

/** One spawn's raw capture as a Buffer (an injected spawn may return null, undefined or a string). Never returned. */
function rawBuffer(buf) {
  return Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ""), "utf8");
}

function tail(masked) {
  const truncated = masked.length > INLINE_STREAM_CAP_BYTES;
  return { text: masked.subarray(Math.max(0, masked.length - INLINE_STREAM_CAP_BYTES)).toString("utf8"), bytes: masked.length, truncated };
}

/**
 * The spawn list for one recorded entry, built now. The vitest entry is checked file by file and
 * partitioned now, from its frozen list only; nothing outside that list can reach an argv.
 */
export function plannedRuns(projectRoot, entry) {
  if (entry.source !== "testFiles") {
    const problem = scriptPathProblem(projectRoot, entry.argv?.[1]);
    if (problem) throw new CommandScopeError("program_missing", `${entry.argv?.[1]}: ${problem}; nothing was run.`);
    return [{ tier: null, argv: [...entry.argv] }];
  }
  const files = Array.isArray(entry.testFiles) ? [...entry.testFiles] : [];
  const failing = files.map((p) => ({ entry: p, reason: testFileRuntimeProblem(projectRoot, p) })).filter((x) => x.reason);
  if (failing.length) {
    const reason = failing.some((x) => x.reason === "does not exist") ? "test_file_missing" : "test_file_invalid";
    throw new CommandScopeError(reason, "A frozen test file failed the run-time check; nothing was run.", { entries: failing });
  }
  const vitestProblem = scriptPathProblem(projectRoot, VITEST_ENTRY);
  if (vitestProblem) throw new CommandScopeError("program_missing", `${VITEST_ENTRY}: ${vitestProblem}; nothing was run.`);
  return partitionByConfigAllTiers(projectRoot, files)
    .filter((part) => part.paths?.length)
    // --no-allowOnly: vitest refuses a focused (.only) test, as it did while this environment set CI.
    .map((part) => ({ tier: part.tier, argv: ["node", VITEST_ENTRY, "run", "--config", part.config, "--no-allowOnly", ...part.paths] }));
}

/** Run one recorded entry. The caller has already checked ownership, the scope digest and the id. */
export function runScopedCommand(projectRoot, entry, { timeout = RUN_TIMEOUT_MS, execPath = process.execPath, spawn = spawnSync, outputPath = null } = {}) {
  const target = outputPath ? resolveScratchpadOutput(outputPath, projectRoot) : null;
  const runs = plannedRuns(projectRoot, entry);
  const started = Date.now();
  const results = [];
  // One private HOME for this run (every partition), created only after every check above passed
  // and removed on every return path: success, failure, spawn error and timeout.
  const home = createPrivateHome(RUN_HOME_PREFIX);
  try {
    fs.mkdirSync(path.join(home, "tmp"), { mode: 0o700 });
    const env = fixedCommandEnv(home, execPath);
    for (const run of runs) {
      const r = spawn(execPath, run.argv.slice(1), {
        cwd: projectRoot,
        shell: false,
        env,
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: OUTPUT_FILE_CAP_BYTES + 1,
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Every spawn error is observed and recorded (R9/R4): timeout, output over maxBuffer, failure to start.
      const error = r.error ? String(r.error.code || "unknown") : null;
      const timedOut = error === "ETIMEDOUT";
      // The raw capture is kept only inside this function and masked once, joined with every other
      // partition's, below: masking each partition alone misses a secret whose bytes span two partitions.
      results.push({ tier: run.tier, argv: run.argv, exitCode: r.status ?? null, signal: r.signal ?? null, timedOut, error, rawStdout: rawBuffer(r.stdout), rawStderr: rawBuffer(r.stderr) });
      // Any spawn error stops further partitions, as a timeout does.
      if (error) break;
    }
  } finally {
    removePrivateHome(home);
  }
  // Mask the joined raw capture of every partition once, before any cap or write.
  const stdout = maskCapture(Buffer.concat(results.map((x) => x.rawStdout)));
  const stderr = maskCapture(Buffer.concat(results.map((x) => x.rawStderr)));
  const timedOut = results.some((x) => x.timedOut);
  const errored = results.find((x) => x.error) ?? null;
  const reason = !errored ? null : errored.error === "ETIMEDOUT" ? "timeout" : errored.error === "ENOBUFS" ? "output_too_large" : "spawn_failed";
  const outputTruncated = reason === "output_too_large";
  const deciding = results.find((x) => x.error || x.exitCode !== 0 || x.signal) ?? results[results.length - 1];
  const out = {
    ok: !reason && results.length > 0 && results.every((x) => x.exitCode === 0 && !x.signal),
    ...(reason ? { reason, message: `${reason}: spawn error ${errored.error} on ${JSON.stringify(errored.argv)}${errored.tier ? ` (tier ${errored.tier})` : ""}; no further partition was run.` } : {}),
    commandId: entry.id,
    source: entry.source,
    argv: entry.argv ? [...entry.argv] : null,
    runs: results.map(({ tier, argv, exitCode, signal, timedOut: t, error: e }) => ({ tier, argv, exitCode, signal, timedOut: t, error: e })),
    exitCode: deciding?.exitCode ?? null,
    signal: deciding?.signal ?? null,
    timedOut,
    error: deciding?.error ?? null,
    ...(outputTruncated ? { outputTruncated: true } : {}),
    durationMs: Date.now() - started,
    stdout: tail(stdout),
    stderr: tail(stderr),
  };
  // A cut capture (ENOBUFS) is never written as if it were the whole output.
  if (target && !outputTruncated) {
    const bytes = Buffer.concat([stdout, stderr]);
    // The imported git-read writeNew re-resolves target's parent immediately before an O_EXCL|O_NOFOLLOW
    // open, so a parent removed or swapped for a symlink during the run refuses invalid_output_path.
    try {
      writeNew(target, bytes);
    } catch (err) {
      // The command has already been attempted. A failed output write must not discard the run
      // result: it is returned as built, with ok false because the requested file was not written.
      // Only a rail refusal (OffRailGitReadError) has its reason and message relayed. Any other throw
      // is an internal error whose text no refusal was written to show, so only its class name and
      // code are reported: the rule guardrailsRunCommand applies to a throw that reaches its catch.
      let outputWriteError;
      if (err instanceof OffRailGitReadError) {
        outputWriteError = { reason: typeof err.reason === "string" && err.reason ? err.reason : "write_failed", message: String(err.message) };
      } else {
        // Read only from an object thrown value, inside one try, because a getter may itself throw.
        let name = "";
        let codeValue = "";
        if (typeof err === "object" && err !== null) {
          try {
            name = typeof err.constructor?.name === "string" ? err.constructor.name : "";
            codeValue = typeof err.code === "string" ? err.code : "";
          } catch {
            name = "";
            codeValue = "";
          }
        }
        const className = /^[A-Za-z]{1,64}$/.test(name) ? name : "unknown";
        const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(codeValue) ? ` (${codeValue})` : "";
        outputWriteError = { reason: "write_failed", message: `The output file could not be written because of an internal error: ${className}${code}. Nothing in this field comes from the error's message.` };
      }
      // The wording names only what the run observed (R4/R8). A partition started when it carries no
      // spawn error, or only ETIMEDOUT (started, then killed). Any other spawn error (EACCES, ENOENT)
      // means that partition was attempted and failed and may not have started, so it is never "ran".
      const started = results.filter((x) => !x.error || x.error === "ETIMEDOUT").length;
      const failedRun = results.find((x) => x.error && x.error !== "ETIMEDOUT") ?? null;
      const what = failedRun
        ? `The command was attempted and failed (spawn error ${failedRun.error}) after ${started} of ${results.length} partition(s) started`
        : started > 0
          ? `The command ran (exit code ${out.exitCode ?? "none"}${out.signal ? `, signal ${out.signal}` : ""})`
          : "No partition of the command was run";
      const note = `${what}, but its output file was not written (${outputWriteError.reason}); the run result and the inline stdout and stderr tails are returned as captured.`;
      out.ok = false;
      if (!out.reason) out.reason = "output_write_failed";
      out.message = out.message ? `${out.message} ${note}` : note;
      out.outputWriteError = outputWriteError;
      return out;
    }
    out.outputPath = target;
    out.outputBytes = bytes.length;
    out.outputSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  }
  return out;
}
