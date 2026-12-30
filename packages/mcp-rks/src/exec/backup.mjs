import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
// backlog.feat.guard-change-refused-before-build (AC52(b)): the subpath, never the @routekit/telemetry barrel.
import { TelemetryStorage } from "@routekit/telemetry/storage";
import { CHILD_SECTION_LOCKED } from "../shared/guard-surface.mjs";

/**
 * Paths exec must never take away from the user, in ANY direction.
 *
 * ONE list, three renderings. The previous code carried the same intent as three
 * separate literals — a `:(exclude)notes` on the stash, a `:!notes` on the
 * checkout, and `--exclude=.rks --exclude=notes` on the clean — and they
 * disagreed. `createBackup` stashed `.rks/` state that `cleanupWorkingTree` was
 * careful to preserve, so a child project's committed `.rks/project.json` went
 * into a stash and never came back.
 *
 * A test written to assert those literals agreed passed anyway, because it
 * checked `notes/` and the divergence was one directory over. Deriving all three
 * from this array is what makes the agreement structural: there is no second
 * list to fall out of step with.
 *
 * - `notes/`    — governor-managed story metadata; the phase write lives here.
 * - `.rks/`     — rks state, diagnostics, telemetry, project config.
 * - `.routekit/`— runtime state and hook configuration.
 *
 * These mirror the exemptions in `computeUnexpectedFiles` (server/test-runner.mjs)
 * and `getUncommittedFiles` (utils/git.mjs). Adding a path here without adding
 * it there — or vice versa — reintroduces the asymmetry this constant exists to
 * eliminate.
 */
export const PROTECTED_PATHS = ["notes", ".rks", ".routekit"];

/** `git stash push` form: magic exclude pathspecs. */
export const PROTECTED_PATHSPEC_EXCLUDES = PROTECTED_PATHS.map(p => `:(exclude)${p}`);

/** `git checkout` form: short exclude pathspecs. Spares TRACKED files. */
export const PROTECTED_CHECKOUT_EXCLUDES = PROTECTED_PATHS.map(p => `:!${p}`);

// ---------------------------------------------------------------------------------------------
// backlog.feat.guard-change-refused-before-build (AC42, AC52, AC53): the run write ledger, the AC42
// baseline and check, and the AC42 restore.
//
// The ledger holds, for each file rks_exec itself writes during one run, the sha256 of the bytes it
// wrote, taken at the write site from the buffer it wrote (never by reading the file back), or "absent"
// after rks_exec deleted or moved it. A command cannot write into this memory, so it cannot forge an
// entry. Lives here, beside the write record, because exec.mjs imports fix-planner.mjs and a helper
// there would be circular; this module imports nothing from ../server/.
//
// Keyed by the resolved runDir. recordRunWrite accepts only a path inside the run folder or the run's
// plan archive (AC52(a)); recordExecOwnWrite accepts only the five AC52(c) writes, each from its own
// writer, for the path that writer computed. With no ledger open, recording is a no-op and every
// reader behaves as before.
// ---------------------------------------------------------------------------------------------
const RUN_LEDGERS = new Map();
export const LEDGER_ABSENT = "absent";

/** The AC52(c) writers: whole-file paths (project-relative) and append paths. */
const EXEC_OWN_WHOLE = {
  runProjectTests: [".rks/test-runner-debug.json", ".rks/test-runner-full-output.txt"],
};
const EXEC_OWN_APPEND = {
  appendCsvRow: ".rks/telemetry/summary.csv",
  recordIntervention: ".rks/state/interventions.jsonl",
};
const EXEC_OWN_APPEND_PATHS = Object.values(EXEC_OWN_APPEND);

function ledgerSha(bytes) {
  return createHash("sha256").update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes).digest("hex");
}

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return Buffer.from(bytes);
  if (bytes instanceof Uint8Array) return Buffer.from(bytes);
  return Buffer.from(String(bytes ?? ""), "utf8");
}

function slashRel(from, to) {
  return path.relative(from, to).split(path.sep).join("/");
}

function isInside(dir, abs) {
  const rel = path.relative(dir, abs);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Open the ledger for one rks_exec run (AC52). planArchiveRel is the run's plan archive, relative to
 * projectRoot (planArchiveRelPath(runId)), or null.
 */
export function openRunWriteLedger({ projectRoot, runDir, planArchiveRel = null } = {}) {
  if (!projectRoot || !runDir) return null;
  const root = path.resolve(projectRoot);
  const key = path.resolve(runDir);
  const ledger = {
    projectRoot: root,
    runDir: key,
    planArchivePath: planArchiveRel ? path.resolve(root, planArchiveRel) : null,
    entries: new Map(), // absolute path -> { digest, hash|null } (hash: an un-digested sha256 state)
    own: new Map(), // AC52(c) whole-file absolute path -> digest
    telemetryJson: null, // the one per-run telemetry JSON recordTelemetry computed
    appends: new Map(), // AC52(c) append absolute path -> Buffer[] appended after the baseline
    appendBaseline: null, // Map<abs, { digest, length } | "absent"> once captured
    lastRecord: null,
    preserved: null,
  };
  RUN_LEDGERS.set(key, ledger);
  return ledger;
}

/** Close the ledger for one run. Never throws. */
export function closeRunWriteLedger(runDir) {
  if (!runDir) return;
  try { RUN_LEDGERS.delete(path.resolve(runDir)); } catch { /* never throws */ }
}

/** True while a ledger is open for runDir. */
export function isRunWriteLedgerOpen(runDir) {
  return Boolean(runDir) && RUN_LEDGERS.has(path.resolve(runDir));
}

function openLedger(runDir) {
  return runDir ? RUN_LEDGERS.get(path.resolve(runDir)) || null : null;
}

/** The ledgers open for projectRoot. */
function ledgersForProject(projectRoot) {
  if (!projectRoot) return [];
  const root = path.resolve(projectRoot);
  return [...RUN_LEDGERS.values()].filter((l) => l.projectRoot === root);
}

/** AC52(a): absPath is inside the ledger's run folder or is its plan archive. */
function ledgerAdmits(ledger, abs) {
  return (ledger.planArchivePath && abs === ledger.planArchivePath) || isInside(ledger.runDir, abs);
}

/**
 * Record the bytes rks_exec just wrote to absPath, a path inside runDir or the run's plan archive
 * (AC52(a)). Returns { recorded, reason }.
 */
export function recordRunWrite(runDir, absPath, bytes) {
  const ledger = openLedger(runDir);
  if (!ledger) return { recorded: false, reason: "no_ledger" };
  if (!absPath) return { recorded: false, reason: "no_path" };
  const abs = path.resolve(absPath);
  if (!ledgerAdmits(ledger, abs)) return { recorded: false, reason: "outside_run_folder_and_plan_archive" };
  const hash = createHash("sha256").update(toBuffer(bytes));
  ledger.entries.set(abs, { digest: hash.copy().digest("hex"), hash });
  return { recorded: true, reason: null };
}

/**
 * Record bytes rks_exec appended to a run-folder file it wrote earlier in this run. When the ledger does
 * not hold the file's earlier bytes, the entry is dropped and the file is not exempt.
 */
export function recordRunAppend(runDir, absPath, appended) {
  const ledger = openLedger(runDir);
  if (!ledger) return { recorded: false, reason: "no_ledger" };
  const abs = path.resolve(absPath);
  if (!ledgerAdmits(ledger, abs)) return { recorded: false, reason: "outside_run_folder_and_plan_archive" };
  const prior = ledger.entries.get(abs);
  if (!prior || !prior.hash) {
    ledger.entries.delete(abs);
    return { recorded: false, reason: "no_earlier_bytes" };
  }
  // The prior state is never updated in place: digest() finalizes a Hash, so each digest is taken
  // from a copy and the stored state stays open for the next append.
  const hash = prior.hash.copy().update(toBuffer(appended));
  ledger.entries.set(abs, { digest: hash.copy().digest("hex"), hash });
  return { recorded: true, reason: null };
}

/** Record that rks_exec removed absPath (a file, or a folder and every recorded file under it). */
function recordRunRemoval(runDir, absPath) {
  const ledger = openLedger(runDir);
  if (!ledger) return;
  const key = path.resolve(absPath);
  if (!ledgerAdmits(ledger, key)) return;
  for (const p of [...ledger.entries.keys()]) {
    if (isInside(key, p)) ledger.entries.set(p, { digest: LEDGER_ABSENT, hash: null });
  }
  ledger.entries.set(key, { digest: LEDGER_ABSENT, hash: null });
}

/**
 * Record that rks_exec moved src to dst (a file or a folder). The source is recorded absent; the
 * destination carries the digest and hash state the ledger holds for the source, and a source with no digest leaves
 * the destination with no entry (not exempt).
 */
function recordRunMove(runDir, src, dst) {
  const ledger = openLedger(runDir);
  if (!ledger) return;
  const from = path.resolve(src);
  const to = path.resolve(dst);
  const moved = [];
  for (const [p, entry] of ledger.entries) {
    if (entry.digest === LEDGER_ABSENT) continue;
    if (p === from) moved.push([p, to, entry]);
    else if (isInside(from, p)) moved.push([p, path.join(to, path.relative(from, p)), entry]);
  }
  for (const p of [...ledger.entries.keys()]) {
    if (p === to || isInside(to, p)) ledger.entries.delete(p);
  }
  for (const [p, dest, entry] of moved) {
    if (ledgerAdmits(ledger, dest)) ledger.entries.set(dest, entry);
    ledger.entries.set(p, { digest: LEDGER_ABSENT, hash: null });
  }
  if (ledgerAdmits(ledger, from)) ledger.entries.set(from, { digest: LEDGER_ABSENT, hash: null });
}

/**
 * AC52(c): record a write rks_exec made outside the run folder, from the bytes its writer wrote. Accepted
 * only from the named writer, for the path that writer computed, in its mode (whole file or append), and
 * only when exactly one ledger is open for projectRoot. Returns { recorded, reason }.
 */
export function recordExecOwnWrite(projectRoot, writer, absPath, bytes, { append = false } = {}) {
  try {
    const ledgers = ledgersForProject(projectRoot);
    if (ledgers.length === 0) return { recorded: false, reason: "no_ledger" };
    if (ledgers.length > 1) return { recorded: false, reason: "more_than_one_ledger" };
    const ledger = ledgers[0];
    if (!absPath) return { recorded: false, reason: "no_path" };
    const abs = path.resolve(absPath);
    const rel = slashRel(ledger.projectRoot, abs);
    const buf = toBuffer(bytes);
    if (append) {
      if (!Object.prototype.hasOwnProperty.call(EXEC_OWN_APPEND, writer) || EXEC_OWN_APPEND[writer] !== rel) {
        return { recorded: false, reason: "not_an_exec_own_append" };
      }
      // An append recorded before the AC42 baseline is part of the baseline content.
      if (!ledger.appendBaseline) return { recorded: true, reason: null };
      if (!ledger.appends.has(abs)) ledger.appends.set(abs, []);
      ledger.appends.get(abs).push(buf);
      return { recorded: true, reason: null };
    }
    if (Object.prototype.hasOwnProperty.call(EXEC_OWN_WHOLE, writer)) {
      if (!EXEC_OWN_WHOLE[writer].includes(rel)) return { recorded: false, reason: "not_an_exec_own_write" };
      ledger.own.set(abs, ledgerSha(buf));
      return { recorded: true, reason: null };
    }
    if (writer === "recordTelemetry") {
      const telemetryDir = path.join(ledger.projectRoot, ".rks", "telemetry");
      const name = path.basename(abs);
      const isRunJson = path.dirname(abs) === telemetryDir && name.endsWith(".json") && name !== "summary.csv" && !/^events-.*\.jsonl$/.test(name);
      if (!isRunJson) return { recorded: false, reason: "not_an_exec_own_write" };
      if (ledger.telemetryJson && ledger.telemetryJson !== abs) return { recorded: false, reason: "not_the_run_telemetry_json" };
      ledger.telemetryJson = abs;
      ledger.own.set(abs, ledgerSha(buf));
      return { recorded: true, reason: null };
    }
    return { recorded: false, reason: "not_an_exec_own_writer" };
  } catch (err) {
    return { recorded: false, reason: `record_failed: ${err?.message || err}` };
  }
}

/** The current bytes of absPath, or null when it does not exist. Throws on any other read error. */
function readBytesOrNull(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile()) throw new Error(`${absPath} is not a regular file`);
    return fs.readFileSync(absPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * AC52(c): record, with the AC42 baseline, the two append paths' digest and length (or absent), whether
 * or not git lists them as dirty. Throws when a read fails; captureGuardWriteBaseline refuses then.
 */
export function captureLedgerAppendBaseline(runDir) {
  const ledger = openLedger(runDir);
  if (!ledger) return { captured: false, reason: "no_ledger" };
  const baseline = new Map();
  for (const rel of EXEC_OWN_APPEND_PATHS) {
    const abs = path.join(ledger.projectRoot, rel);
    const bytes = readBytesOrNull(abs);
    baseline.set(abs, bytes === null ? LEDGER_ABSENT : { digest: ledgerSha(bytes), length: bytes.length });
  }
  ledger.appendBaseline = baseline;
  ledger.appends = new Map();
  return { captured: true, reason: null };
}

/**
 * True only while relPath's current bytes are rks_exec's under AC52 (a) or (c): a run-folder or
 * plan-archive path whose digest equals the ledger's (or absent after rks_exec removed it); an AC52(c)
 * whole-file path whose digest equals the digest of the bytes its writer last wrote; an AC52(c) append
 * path holding exactly its content at the AC42 baseline followed by exactly rks_exec's appends. Never throws.
 */
export function ledgerExemptionFor(runDir, relPath) {
  try {
    const ledger = openLedger(runDir);
    if (!ledger || typeof relPath !== "string" || !relPath) return false;
    const abs = path.resolve(ledger.projectRoot, relPath);
    const entry = ledger.entries.get(abs);
    if (entry) {
      const now = readBytesOrNull(abs);
      if (entry.digest === LEDGER_ABSENT) return now === null;
      return now !== null && ledgerSha(now) === entry.digest;
    }
    if (ledger.own.has(abs)) {
      const now = readBytesOrNull(abs);
      return now !== null && ledgerSha(now) === ledger.own.get(abs);
    }
    if (ledger.appendBaseline && ledger.appendBaseline.has(abs)) {
      const before = ledger.appendBaseline.get(abs);
      const appended = Buffer.concat(ledger.appends.get(abs) || []);
      const now = readBytesOrNull(abs);
      // Absent now (e.g. absent at the baseline and nothing exec appended): never exempt.
      if (now === null) return false;
      const baseLen = before === LEDGER_ABSENT ? 0 : before.length;
      if (now.length !== baseLen + appended.length) return false;
      if (before !== LEDGER_ABSENT && ledgerSha(now.subarray(0, baseLen)) !== before.digest) return false;
      return now.subarray(baseLen).equals(appended);
    }
    return false;
  } catch {
    return false;
  }
}

/** The one ledger open for projectRoot, or null (none, or more than one). */
function soleLedgerFor(projectRoot) {
  const ledgers = ledgersForProject(projectRoot);
  return ledgers.length === 1 ? ledgers[0] : null;
}

/** The current sha256 of a file, or "absent". Throws on a read error other than not-found. */
function currentDigest(absPath) {
  let bytes;
  try {
    bytes = fs.readFileSync(absPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return LEDGER_ABSENT;
    throw err;
  }
  return ledgerSha(bytes);
}

/**
 * AC53: while a ledger is open for runDir and holds the write record, the record on disk is trusted
 * only when its digest equals the ledger's. Returns null when there is nothing to compare (no ledger,
 * or the record was not written in this run), else { trusted, own } where own is the last record value
 * rks_exec persisted (held in memory).
 */
function writeRecordTrust(runDir) {
  const ledger = openLedger(runDir);
  if (!ledger) return null;
  const file = path.resolve(writeRecordPath(runDir));
  const entry = ledger.entries.get(file);
  if (!entry || entry.digest === LEDGER_ABSENT) {
    // AC56(a): while a ledger is open no reader falls back to an unchecked read. With no ledger digest for
    // the path, a file there was not written there by rks_exec (the AC53 case); no file there reads absent.
    let present = true;
    try {
      fs.lstatSync(file);
    } catch (err) {
      if (err && err.code === "ENOENT") present = false;
    }
    return present
      ? { trusted: false, own: ledger.lastRecord ?? null, read: null }
      : { trusted: true, own: ledger.lastRecord ?? null, read: { status: "absent" } };
  }
  // The record is read ONCE: its digest is checked and `read` is parsed from exactly those bytes, so a
  // caller never re-reads the file between the trust check and its use (no check/use race).
  let bytes = null;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    bytes = null;
  }
  const trusted = bytes !== null && ledgerSha(bytes) === entry.digest;
  return { trusted, own: ledger.lastRecord, read: trusted ? parseRecordText(bytes.toString("utf8")) : null };
}

/** The AC53 reason for a write record that changed after rks_exec wrote it. Never says "could not be parsed". */
export const WRITE_RECORD_CHANGED_REASON =
  "write record changed after rks_exec wrote it (its content no longer matches what rks_exec saved); nothing was reverted from it and nothing was saved into it, so any protected file the plan wrote is still on disk";

// ---- the AC42 baseline, check and restore -------------------------------------------------------

const GUARD_GIT_TIMEOUT_MS = 60_000;

/** One git read for the guard-write check, spawned as `git` through PATH. Throws on any failure. */
// Every guard read sees the real tree: no fsmonitor or untracked cache can hide a change, and every
// pathspec is literal (a path holding *, ? or [ never matches other paths).
const GUARD_GIT_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
function guardGit(projectRoot, args) {
  const r = spawnSync("git", [...GUARD_GIT_CONFIG, ...args], { cwd: projectRoot, encoding: "utf8", timeout: GUARD_GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" } });
  if (r.error) throw new Error(`git ${args.join(" ")} failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} exited ${r.status}: ${String(r.stderr || "").trim() || "no stderr"}`);
  return String(r.stdout || "");
}

/**
 * Every path `git status --porcelain -z -uall --no-renames` reports. Renames are off, so each side of a
 * rename is its own entry; a rename or copy code in either column is still parsed with its source field.
 */
function guardStatusPaths(projectRoot, extra = []) {
  const tokens = guardGit(projectRoot, ["status", "--porcelain", "-z", "-uall", "--no-renames", ...extra]).split("\0");
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    out.push(token.slice(3));
    if (/[RC]/.test(code) && i + 1 < tokens.length && tokens[i + 1]) {
      out.push(tokens[i + 1]);
      i += 1;
    }
  }
  return out;
}

function zList(out) {
  return String(out || "").split("\0").filter(Boolean);
}

/** The current content digest of a project-relative path, "absent", or a marker for a non-file. */
function guardDigestOf(projectRoot, rel) {
  const abs = path.join(projectRoot, rel);
  let bytes;
  try {
    const st = fs.lstatSync(abs);
    // A symlink's digest includes where it points, so a re-pointed link is a change.
    if (st.isSymbolicLink()) return `symlink:${ledgerSha(Buffer.from(fs.readlinkSync(abs), "utf8"))}`;
    if (!st.isFile()) return `nonfile:${st.mode}`;
    bytes = fs.readFileSync(abs);
  } catch (err) {
    if (err && err.code === "ENOENT") return LEDGER_ABSENT;
    throw err;
  }
  return ledgerSha(bytes);
}

/** The telemetry events files for each date from startMs to endMs (AC52(b)), absolute. */
export const TELEMETRY_SPAN_MAX_DAYS = 7;
export function telemetryEventFiles(projectRoot, startMs, endMs) {
  // Bounded: a clock that went backwards, a non-finite time or a span longer than TELEMETRY_SPAN_MAX_DAYS
  // throws, so the caller fails closed (a check error, or no exemption), never "nothing found".
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new Error(`the run's telemetry time range is not readable (${startMs} to ${endMs})`);
  if (endMs < startMs) throw new Error(`the clock went backwards since the run started (${new Date(startMs).toISOString()} to ${new Date(endMs).toISOString()})`);
  const storage = new TelemetryStorage(projectRoot);
  const files = new Set();
  const day = 24 * 60 * 60 * 1000;
  const start = new Date(new Date(startMs).toISOString().split("T")[0] + "T00:00:00.000Z").getTime();
  if ((endMs - start) / day > TELEMETRY_SPAN_MAX_DAYS) throw new Error(`the run's telemetry time range is longer than ${TELEMETRY_SPAN_MAX_DAYS} days`);
  for (let t = start; t <= endMs; t += day) files.add(path.resolve(storage.getFilename(new Date(t))));
  files.add(path.resolve(storage.getFilename(new Date(endMs))));
  return [...files];
}

/** AC52(b): a telemetry events file of the run is exempt while its pre-run content is an unchanged prefix. */
function telemetryExempt(projectRoot, baseline, rel) {
  try {
    const abs = path.resolve(projectRoot, rel);
    if (!telemetryEventFiles(projectRoot, baseline.startMs, Date.now()).includes(abs)) return false;
    const now = readBytesOrNull(abs);
    if (now === null) return false;
    const before = baseline.telemetry ? baseline.telemetry[abs] : undefined;
    if (before === undefined) return false;
    if (before === LEDGER_ABSENT) return true;
    if (now.length < before.length) return false;
    return ledgerSha(now.subarray(0, before.length)) === before.digest;
  } catch {
    return false;
  }
}

/** True when relPath is exempt under AC52 (a), (b) or (c) for the run whose ledger is open for projectRoot. */
function ac52Exempt(projectRoot, baseline, rel, runDir = null) {
  const ledger = runDir ? openLedger(runDir) : soleLedgerFor(projectRoot);
  if (ledger && ledgerExemptionFor(ledger.runDir, rel)) return true;
  return Boolean(baseline) && telemetryExempt(projectRoot, baseline, rel);
}

/**
 * The AC42 baseline, taken after exec's base-commit read and before the first preCommand: baseHead,
 * the unfiltered `-uall` status read with a digest (or "absent") of each dirty path, the ignored-path
 * list (an ignored folder as one entry), the telemetry events file's pre-run digest and length, and the
 * AC52(c) append paths' baseline and the section-locked files' text (AC50). Returns the baseline with error null, or with error set to the failed
 * read; never throws. A missing git repository is a failed read.
 */
export function captureGuardWriteBaseline(projectRoot, { runDir = null, baseHead = null } = {}) {
  const baseline = { projectRoot: projectRoot ? path.resolve(projectRoot) : null, runDir: runDir ? path.resolve(runDir) : null, baseHead: null, dirty: {}, ignored: [], telemetry: {}, sectionBefore: {}, startMs: Date.now(), error: null };
  try {
    const head = typeof baseHead === "string" && baseHead.trim() ? baseHead.trim() : guardGit(projectRoot, ["rev-parse", "HEAD"]).trim();
    if (!head) throw new Error("git rev-parse HEAD returned nothing");
    baseline.baseHead = head;
    for (const rel of guardStatusPaths(projectRoot)) baseline.dirty[rel] = guardDigestOf(projectRoot, rel);
    baseline.ignored = zList(guardGit(projectRoot, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]));
    // Every day file the run could write (up to TELEMETRY_SPAN_MAX_DAYS ahead) is recorded, so one that
    // already existed is held to its pre-run prefix; a day file the baseline did not record is never exempt.
    for (const abs of telemetryEventFiles(projectRoot, baseline.startMs, baseline.startMs + (TELEMETRY_SPAN_MAX_DAYS - 1) * 24 * 60 * 60 * 1000)) {
      const bytes = readBytesOrNull(abs);
      baseline.telemetry[abs] = bytes === null ? LEDGER_ABSENT : { digest: ledgerSha(bytes), length: bytes.length };
    }
    // AC50: the section-locked files' text at the baseline (the CLAUDE.md before-text), held in memory.
    for (const file of CHILD_SECTION_LOCKED) {
      const bytes = readBytesOrNull(path.join(projectRoot, file));
      baseline.sectionBefore[file] = bytes === null ? null : bytes.toString("utf8");
    }
    if (runDir) captureLedgerAppendBaseline(runDir);
  } catch (err) {
    baseline.error = `the guard-write baseline could not be read (${err?.message || err})`;
  }
  return baseline;
}

/**
 * The AC42 read at one point (`point`: "after_apply", "after_fix_plan", "final", "completion" or
 * "exit"): every path changed since the baseline (the unfiltered `-uall` status read, the commits since
 * baseHead, the index, and each path dirty at the baseline whose content now differs) that neither the dirty-before rule nor AC52 exempts, the subset the commit and
 * index reads found, and the read error or null. Never throws. The caller applies the guard lists and
 * the deferrals.
 */
export function checkGuardWritesSinceBaseline(projectRoot, baseline, { point = null, runDir = null } = {}) {
  try {
    if (!baseline || baseline.error || !baseline.baseHead) {
      return { paths: [], committedOrStaged: [], error: baseline?.error || "the guard-write baseline was not taken" };
    }
    const fromStatus = guardStatusPaths(projectRoot);
    const fromCommits = zList(guardGit(projectRoot, ["diff", "--no-renames", "--name-only", "-z", baseline.baseHead, "HEAD"]));
    const fromIndex = zList(guardGit(projectRoot, ["diff", "--no-renames", "--cached", "--name-only", "-z"]));
    const commitOrIndex = new Set([...fromCommits, ...fromIndex]);
    // The run's telemetry day files are computed once here, so an unreadable or unbounded time range is a
    // check error (fail closed) rather than a per-path miss.
    telemetryEventFiles(projectRoot, baseline.startMs, Date.now());
    const paths = [];
    // A path dirty before the run is also read from the baseline itself: an untracked file the run
    // deleted no longer shows in any git read, and is a change all the same.
    for (const rel of new Set([...fromStatus, ...fromCommits, ...fromIndex, ...Object.keys(baseline.dirty)])) {
      const digest = guardDigestOf(projectRoot, rel);
      if (Object.prototype.hasOwnProperty.call(baseline.dirty, rel) && baseline.dirty[rel] === digest) continue;
      if (ac52Exempt(projectRoot, baseline, rel, runDir || baseline.runDir)) continue;
      paths.push(rel);
    }
    return { paths, committedOrStaged: paths.filter((p) => commitOrIndex.has(p)), error: null };
  } catch (err) {
    return { paths: [], committedOrStaged: [], error: `the guard-write check could not read the project state at ${point || "a check point"} (${err?.message || err})` };
  }
}

/** True when rel is the ignored entry or lies inside an ignored folder entry of the baseline. */
function insideIgnoredEntry(ignored, rel) {
  for (const entry of ignored || []) {
    if (entry === rel) return true;
    if (entry.endsWith("/") && rel.startsWith(entry)) return true;
  }
  return false;
}

/** True when baseHead holds rel. Throws on a git failure. */
function baseHeadHolds(projectRoot, baseHead, rel) {
  return guardGit(projectRoot, ["ls-tree", "-z", "--name-only", baseHead, "--", rel]).split("\0").filter(Boolean).includes(rel);
}

/**
 * The AC42 restore (ARCH post-build round 1, finding 1). After rollback has returned at an AC42 refusal
 * (or the commit-boundary refusal), put each path back to its state at the baseline: a path baseHead
 * holds and the baseline did not list as dirty gets back its baseHead content, mode and index entry; a
 * path baseHead does not hold, not dirty and not inside an ignored entry is removed from the working tree
 * and the index. Never writes or removes a path under notes/, a path AC52 exempts, a path dirty at the
 * baseline or a path inside an ignored entry; takes baseHead, the dirty list and the ignored list only
 * from `baseline` (memory). Re-reads each path; each one not back at its baseline state is appended to
 * rb.leftBehind with its reason and rb.cleaned is set false. Mutates and returns rb. Never throws.
 */
export function restoreGuardWritesToBaseline(projectRoot, paths, baseline, rb) {
  const result = rb && typeof rb === "object" ? rb : { cleaned: false, leftBehind: [] };
  try {
    if (!Array.isArray(result.leftBehind)) result.leftBehind = [];
    const left = (p, reason) => {
      result.leftBehind.push({ path: p, reason });
      result.cleaned = false;
    };
    const list = Array.isArray(paths) ? paths : [];
    if (list.length === 0) return result;
    if (!baseline || baseline.error || !baseline.baseHead) {
      for (const p of list) left(String(p), "not restored: the guard-write baseline is incomplete, so rks_exec did not touch it");
      return result;
    }
    const root = path.resolve(projectRoot);
    const seen = new Set();
    for (const raw of list) {
      const p = String(raw);
      if (seen.has(p)) continue;
      seen.add(p);
      try {
        const abs = path.resolve(root, p);
        const rel = slashRel(root, abs);
        if (path.isAbsolute(p) || rel === "" || rel.startsWith("..") || path.isAbsolute(rel) || rel !== p.split(path.sep).join("/")) {
          left(p, "outside the project root (or not a project-relative path); not restored");
          continue;
        }
        if (rel === "notes" || rel.startsWith("notes/")) {
          if (!baseHeadOrDirtyUnchanged(root, baseline, rel)) left(rel, "under notes/, which the restore never writes; not restored");
          continue;
        }
        if (ac52Exempt(root, baseline, rel, baseline.runDir)) continue;
        if (Object.prototype.hasOwnProperty.call(baseline.dirty, rel)) {
          if (baseline.dirty[rel] !== guardDigestOf(root, rel)) left(rel, "dirty before the run and changed by it; not restored, so the user's own edit is kept");
          continue;
        }
        if (insideIgnoredEntry(baseline.ignored, rel)) {
          left(rel, "inside a path that was ignored before the run (it may have existed then); not restored or deleted");
          continue;
        }
        // Never write or remove through a symlinked parent: the nearest existing parent folder, resolved,
        // must lie inside the project root and outside .git.
        const unsafe = unsafeRestoreParent(root, abs, rel);
        if (unsafe) {
          left(rel, `not restored: ${unsafe}`);
          continue;
        }
        if (baseHeadHolds(root, baseline.baseHead, rel)) {
          guardGit(root, ["checkout", baseline.baseHead, "--", rel]);
        } else {
          guardGit(root, ["rm", "--cached", "-q", "--ignore-unmatch", "--", rel]);
          const st = (() => { try { return fs.lstatSync(abs); } catch (e) { if (e?.code === "ENOENT") return null; throw e; } })();
          if (st) fs.rmSync(abs, { recursive: false, force: false });
        }
        // Re-read: no change in the working tree or the index, and none in baseHead..HEAD.
        const status = guardStatusPaths(root, ["--", rel]);
        const committed = zList(guardGit(root, ["diff", "--no-renames", "--name-only", "-z", baseline.baseHead, "HEAD", "--", rel]));
        if (status.length > 0 || committed.length > 0) {
          left(rel, committed.length > 0 ? "still changed in the commits since the run started; not restored" : "the restore left other bytes than the baseline; not restored");
        }
      } catch (err) {
        left(p, `not restored: ${err?.message || err}`);
      }
    }
  } catch (err) {
    try {
      result.cleaned = false;
      result.leftBehind.push({ path: null, reason: `the guard-write restore failed: ${err?.message || err}` });
    } catch { /* never throws */ }
  }
  return result;
}

/**
 * Why restoring rel would be unsafe, or null. The nearest existing parent folder of abs is resolved with
 * realpath and must be inside the resolved project root and not inside its .git folder; rel itself must
 * not be under .git. Throws on a read error other than not-found (the caller reports it).
 */
function unsafeRestoreParent(root, abs, rel) {
  if (rel === ".git" || rel.startsWith(".git/")) return "inside .git";
  const realRoot = fs.realpathSync(root);
  let dir = path.dirname(abs);
  for (;;) {
    try {
      fs.lstatSync(dir);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      const up = path.dirname(dir);
      if (up === dir) return "no existing parent folder";
      dir = up;
    }
  }
  const realDir = fs.realpathSync(dir);
  const fromRoot = path.relative(realRoot, realDir);
  if (fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) return "its parent folder resolves outside the project root (a symlinked parent)";
  const top = fromRoot.split(path.sep)[0];
  if (top === ".git") return "its parent folder resolves inside .git";
  return null;
}

/** A notes/ path is at its baseline state when it is unchanged since the baseline. Never throws. */
function baseHeadOrDirtyUnchanged(root, baseline, rel) {
  try {
    if (Object.prototype.hasOwnProperty.call(baseline.dirty, rel)) return baseline.dirty[rel] === guardDigestOf(root, rel);
    return guardStatusPaths(root, ["--", rel]).length === 0;
  } catch {
    return false;
  }
}

// backlog.fix.rungit-and-backup-git-spawns-unbounded: time bounds for the stash, restore and cleanup
// spawns. Private to this module (the two git helpers carry their own): this file must not import
// from the server directory. A stash scales with the size of the tree, so it gets the longer bound.
const STASH_TIMEOUT_MS = 300_000;
const WORKTREE_TIMEOUT_MS = 120_000;

/** Name a timed-out child from the observed ETIMEDOUT; null otherwise. Check it before `status`. */
function describeTimeout(res, label, timeoutMs) {
  return res?.error?.code === "ETIMEDOUT" ? `${label} timed out after ${timeoutMs}ms` : null;
}

/** Name a child that did not exit by itself (spawn error or signal); "" when git exited. */
function describeKill(res, label) {
  if (res.error) return `${label} spawn error: ${res.error.message || String(res.error)}`;
  return res.signal ? `${label} killed by ${res.signal}` : "";
}

export function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function copyRecursive(src, dest) {
  const stats = fs.statSync(src);
  if (stats.isDirectory()) {
    ensureDir(dest);
    for (const name of fs.readdirSync(src)) {
      // skip special directories
      if (name === ".rks" || name === ".git" || name === "node_modules") continue;
      const s = path.join(src, name);
      const d = path.join(dest, name);
      copyRecursive(s, d);
    }
  } else if (stats.isFile()) {
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
  }
}

/**
 * Resolve the current tip of the stash reflog as a commit SHA.
 *
 * `git rev-parse -q --verify refs/stash` exits non-zero with empty stdout when
 * the repo has never stashed, so a null return means "no stash ref exists".
 * This is the only reliable machine discriminator for "did we create a stash":
 * `git stash push` prints `Saved working directory and index state ...` and
 * never emits a `stash@{N}` reflog selector, so stdout cannot be parsed for one.
 */
//
// backlog.fix.stash-ref-read-error-not-absent: three outcomes, never two. Returns `{ sha }` when
// the ref is present, `{ sha: null }` when it is ABSENT (exit 1 with empty stdout and stderr), and
// `{ error }` for every other outcome (another exit status, exit 0 with empty stdout, a spawn error
// in res.error, a signal or timeout). A failed read is surfaced, never mapped to "no stash ref".
// Same rule as server/git/git-core.mjs readStashRef.
function readStashSha(projectRoot) {
  const res = spawnSync("git", ["rev-parse", "-q", "--verify", "refs/stash"], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
  if (!res) return { error: "git rev-parse refs/stash returned no result" };
  if (res.error) return { error: `git rev-parse refs/stash spawn error: ${res.error.message || String(res.error)}` };
  const stdout = (res.stdout || "").trim();
  const stderr = (res.stderr || "").trim();
  if (res.status === 0) {
    return stdout ? { sha: stdout } : { error: "git rev-parse refs/stash exited 0 with no output" };
  }
  if (res.status === 1 && !stdout && !stderr) return { sha: null };
  const how = res.signal ? `killed by ${res.signal}` : `exited ${res.status}`;
  return { error: `git rev-parse refs/stash ${how}${stderr ? `: ${stderr}` : ""}` };
}

/**
 * Build the pathspec passed after `--` to the backup stash push.
 *
 * Starts from `:/` and, per protected path, keeps today's `:(exclude)<p>` EXCEPT
 * when `<p>` is itself gitignored (`check-ignore -q` exits 0) AND nothing is
 * tracked beneath it (`ls-files -z` exits 0 with empty output). Git refuses a
 * pathspec that names such a path ("The following paths are ignored by one of
 * your .gitignore files"), exits 1 after saving the entry, and leaves the tree
 * uncleared. Omitting the exclude there is safe: git does not descend into an
 * excluded directory, so every untracked entry beneath it is ignored, and
 * `stash push -u` (without `-a`) never stashes ignored files; with nothing
 * tracked beneath it, the stash records and removes nothing under `<p>`.
 *
 * Every other case keeps the exclude, including a path with only ignored
 * children. An ignored protected path with a tracked entry beneath it also
 * keeps the exclude; that layout still fails as before and is a known unfixed
 * case. The result is always a subset of today's items, in today's order, so
 * argv never grows.
 *
 * Fail closed: any probe status outside its expected set, or a probe spawn
 * error, keeps the exclude and records a warning naming the path and probe.
 *
 * @param {string} projectRoot
 * @param {{ run?: Function }} [opts] spawnSync-compatible runner for the probes only.
 * @returns {{ pathspec: string[], warnings: string[] }}
 */
export function buildStashPathspec(projectRoot, { run = spawnSync } = {}) {
  const pathspec = [":/"];
  const warnings = [];
  const probe = (args) => run("git", args, { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
  const describeProbe = (r) => (r && r.error)
    ? `spawn error: ${r.error.message}`
    : `exit ${r ? r.status : "unknown"}${r && r.stderr ? `: ${String(r.stderr).trim()}` : ""}`;

  for (const p of PROTECTED_PATHS) {
    const exclude = `:(exclude)${p}`;
    const ci = probe(["check-ignore", "-q", "--", p]);
    if (!ci || ci.error || (ci.status !== 0 && ci.status !== 1)) {
      warnings.push(`protected path '${p}': git check-ignore probe failed (${describeProbe(ci)}); keeping ${exclude}`);
      pathspec.push(exclude);
      continue;
    }
    if (ci.status === 1) {
      pathspec.push(exclude);
      continue;
    }
    const ls = probe(["ls-files", "-z", "--", p]);
    if (!ls || ls.error || ls.status !== 0) {
      warnings.push(`protected path '${p}': git ls-files probe failed (${describeProbe(ls)}); keeping ${exclude}`);
      pathspec.push(exclude);
      continue;
    }
    if ((ls.stdout || "") !== "") pathspec.push(exclude);
    // else: ignored with nothing tracked beneath it, so no item for p.
  }
  return { pathspec, warnings };
}

// ── Pre-existing untracked paths (backlog.fix.exec-dirty-tree-gate-untracked-files) ──────────────
//
// The exec dirty-tree gate admits untracked paths. Every later step that could lose one must spare
// it: the backup stash (`stash push -u` would take it, and the success path drops that stash), the
// rollback clean (`git clean -fd` would delete it) and rks_exec_abort's clean. The gate records the
// admitted paths in the run directory before any mutation, and those steps read that record.

/** Preserved-untracked record, relative to the run directory. */
export const PRESERVED_UNTRACKED_RELATIVE_PATH = path.join("apply", "preserved-untracked.json");

/**
 * `git status --porcelain=v1 -z`, keeping each entry's two-letter status code (getUncommittedFiles
 * drops it). Untracked directories stay collapsed as `dir/`. Returns [] when git fails, so the caller
 * treats every path as modified (fail closed).
 * @returns {Array<{ code: string, path: string, untracked: boolean }>}
 */
export function readPorcelainStatus(projectRoot, { run = spawnSync } = {}) {
  const r = run("git", ["status", "--porcelain=v1", "-z"], { cwd: projectRoot, encoding: "utf8", timeout: 30_000 });
  if (!r || r.error || r.status !== 0) return [];
  const tokens = String(r.stdout || "").split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    entries.push({ code, path: token.slice(3), untracked: code === "??" });
    // -z writes a rename or copy source as the next token: skip it.
    if (code[0] === "R" || code[0] === "C") i += 1;
  }
  return entries;
}

/** True when an untracked status entry is the path itself, or a collapsed `dir/` entry above it. */
export function untrackedEntryCovers(entry, p) {
  if (typeof entry !== "string" || typeof p !== "string" || !entry) return false;
  return entry === p || (entry.endsWith("/") && p.startsWith(entry));
}

/**
 * Write the run's preserved-untracked record atomically. Never throws.
 * @returns {{ ok: true, path: string } | { ok: false, error: string }}
 */
export function writePreservedUntracked(runDir, { paths = [], planTargets = [] } = {}) {
  if (!runDir) return { ok: false, error: "no run directory" };
  const file = path.join(runDir, PRESERVED_UNTRACKED_RELATIVE_PATH);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    ensureDir(path.dirname(file));
    const preservedBytes = `${JSON.stringify({ version: 1, paths: [...paths], planTargets: [...planTargets] }, null, 2)}\n`;
    fs.writeFileSync(tmp, preservedBytes, "utf8");
    recordRunWrite(runDir, tmp, preservedBytes);
    fs.renameSync(tmp, file);
    recordRunMove(runDir, tmp, file);
    // AC53: while the run's ledger is open, rollback takes this list from memory, never from the file.
    const ledger = openLedger(runDir);
    if (ledger) ledger.preserved = { paths: [...paths], planTargets: [...planTargets] };
    return { ok: true, path: file };
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    // AC56(b): the temp path is recorded absent, so a temp file left on disk is never exempt.
    recordRunRemoval(runDir, tmp);
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Read the run's preserved-untracked record. Never throws.
 * @returns {{ status: "absent" | "ok" | "unparseable", paths: string[], planTargets: string[], error?: string }}
 */
export function readPreservedUntracked(runDir) {
  const none = { paths: [], planTargets: [] };
  if (!runDir) return { status: "absent", ...none };
  // AC53: while rks_exec's ledger is open, the list is the one rks_exec wrote, held in memory.
  const ledger = openLedger(runDir);
  if (ledger) {
    return ledger.preserved
      ? { status: "ok", paths: [...ledger.preserved.paths], planTargets: [...ledger.preserved.planTargets] }
      : { status: "absent", ...none };
  }
  const file = path.join(runDir, PRESERVED_UNTRACKED_RELATIVE_PATH);
  if (!fs.existsSync(file)) return { status: "absent", ...none };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const strings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");
    if (!parsed || !strings(parsed.paths) || !strings(parsed.planTargets)) {
      return { status: "unparseable", ...none, error: "record has no string paths/planTargets arrays" };
    }
    return { status: "ok", paths: parsed.paths, planTargets: parsed.planTargets };
  } catch (err) {
    return { status: "unparseable", ...none, error: err?.message || String(err) };
  }
}

export function createBackup(projectRoot, problemId = null, { pathspecRunner, stashRunner, preserveUntracked = [] } = {}) {
  const backupsDir = path.join(projectRoot, ".rks", "backups");
  ensureDir(backupsDir);
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const folder = path.join(backupsDir, `backup-${ts}`);
  ensureDir(folder);

  // If repo has git, try to stash (preferred; fast and reversible)
  if (fs.existsSync(path.join(projectRoot, ".git"))) {
    // notes/ is deliberately excluded: a pathspec-less stash resets index AND
    // worktree to HEAD, which reverts the story note's phase to its last
    // committed value. cleanupWorkingTree already excludes notes at :130/:138;
    // this makes createBackup agree with it.
    // ':/' is git's everything-from-the-root magic (cwd-independent, unlike '.').
    // '--' is optional after an explicit `push`, but is included so a pathspec
    // beginning with ':' can never be re-parsed as an option.
    const message = problemId ? `rks.exec backup ${problemId} ${ts}` : `rks.exec backup ${ts}`;
    const before = readStashSha(projectRoot);
    if (before.error) {
      // backlog.fix.stash-ref-read-error-not-absent: without a readable before-ref the ref movement
      // cannot be judged, so no push is spawned. Nothing is stashed and the tree is untouched, which
      // the code observed on this path: stashCreated is false, not unknown.
      console.error(`[rks.exec] backup refs/stash read failed before the push: ${before.error}`);
      return {
        type: "git-stash",
        success: false,
        msg: "",
        stashCreated: false,
        stashSha: null,
        problemId,
        pathspecWarnings: [],
        stashSpawnError: null,
        stashRefReadError: { stage: "before", error: before.error },
      };
    }
    const beforeSha = before.sha;
    // Pathspec: ':/' plus each protected path's exclude, minus any protected
    // path that is itself gitignored with nothing tracked beneath it (see
    // buildStashPathspec). Probe failures fall back to the exclude and are
    // logged here, since no consumer reads the returned field.
    const { pathspec, warnings: pathspecWarnings } = buildStashPathspec(
      projectRoot,
      pathspecRunner ? { run: pathspecRunner } : {},
    );
    for (const w of pathspecWarnings) {
      console.error(`[rks.exec] backup pathspec warning: ${w}`);
    }
    const runStash = stashRunner || spawnSync;
    // backlog.fix.exec-dirty-tree-gate-untracked-files: pre-existing untracked paths the gate admitted
    // are excluded, so the success path's stash drop cannot take them with it.
    const stashPathspec = [...pathspec, ...preserveUntracked.map((p) => `:(top,literal,exclude)${p}`)];
    const res = runStash("git", ["stash", "push", "-u", "-m", message, "--", ...stashPathspec], { cwd: projectRoot, encoding: "utf8", timeout: STASH_TIMEOUT_MS });
    // A timed-out push may have done nothing, part or all of its work. The structured flag (present
    // only when true) tells exec to refuse and rollback to skip the working-tree cleanup.
    const pushTimeout = describeTimeout(res, "git stash push", STASH_TIMEOUT_MS);
    const timedOutField = pushTimeout ? { stashPushTimedOut: true } : {};
    const stashSpawnError = pushTimeout ?? (res && res.error ? String(res.error.message) : null);
    if (stashSpawnError !== null) {
      console.error(`[rks.exec] backup stash spawn error: ${stashSpawnError}`);
    }
    const success = res.status === 0;
    const msg = (res.stdout || res.stderr || "").trim();
    const after = readStashSha(projectRoot);
    if (after.error) {
      // The push ran; whether it created an entry is unobserved. stashCreated is null (unknown),
      // never false, and the backup is never reported successful.
      console.error(`[rks.exec] backup refs/stash read failed after the push: ${after.error}`);
      return {
        type: "git-stash",
        success: false,
        msg,
        stashCreated: null,
        stashSha: null,
        problemId,
        pathspecWarnings,
        stashSpawnError,
        ...timedOutField,
        stashRefReadError: { stage: "after", error: after.error },
      };
    }
    const afterSha = after.sha;
    // Content-addressed handle. Note `success` is TRUE when there was nothing to
    // stash — `git stash push` exits 0 and prints "No local changes to save" —
    // so `success` cannot discriminate; only the ref movement can.
    const stashCreated = Boolean(afterSha) && afterSha !== beforeSha;
    return {
      type: "git-stash",
      success: success && !pushTimeout,
      msg,
      stashCreated,
      stashSha: stashCreated ? afterSha : null,
      problemId,
      pathspecWarnings,
      stashSpawnError,
      ...timedOutField,
    };
  }

  // Non-git fallback: copy files (exclude .rks, .git, node_modules)
  for (const name of fs.readdirSync(projectRoot)) {
    if (name === ".rks" || name === ".git" || name === "node_modules") continue;
    const s = path.join(projectRoot, name);
    const d = path.join(folder, name);
    copyRecursive(s, d);
  }
  return { type: "file-copy", path: folder };
}

export function restoreBackup(projectRoot, backupMeta) {
  if (!backupMeta) return { restored: false, error: "no backupMeta provided" };

  if (backupMeta.type === "git-stash") {
    // No stash was created for this run — there is nothing of ours to restore.
    // Selecting "the newest entry matching 'rks.exec backup'" here would pop an
    // UNRELATED run's stash: the substring carries no run identity, and orphaned
    // entries accumulate. Since the stash excludes notes/, "nothing stashed" is
    // the normal outcome, so this branch is the common case.
    if (backupMeta.stashCreated === false) {
      // `nothingToRestore` is the STRUCTURED discriminator the rolledBack derivation reads
      // (test-runner.mjs deriveRolledBack). It must not be inferred from the error text.
      return { restored: false, nothingToRestore: true, error: "no backup stash was created for this run — nothing to restore" };
    }
    if (backupMeta.stashCreated !== true || !backupMeta.stashSha) {
      // backlog.fix.stash-ref-read-error-not-absent: stashCreated null is UNKNOWN, not "none". It is
      // reached when refs/stash could not be read after the backup push (a before-read failure
      // reports stashCreated false, because no push ran). The entry may exist, so this is never
      // nothingToRestore, and the rollback is not reported complete.
      const readError = backupMeta.stashRefReadError?.error;
      const detail = readError ? ` (${readError})` : "";
      return {
        restored: false,
        error: `refs/stash could not be read after the backup push${detail}; a backup stash may exist, check git stash list for the rks.exec backup entry`,
      };
    }

    // A SHA handle forces `apply`: git documents that `pop` accepts only a
    // stash@{N} reference. Dropping is a separate SHA-equality step.
    const applyRes = spawnSync("git", ["stash", "apply", backupMeta.stashSha], { cwd: projectRoot, encoding: "utf8", timeout: STASH_TIMEOUT_MS });
    const msg = (applyRes.stdout || applyRes.stderr || "").trim();
    const applyTimeout = describeTimeout(applyRes, "git stash apply", STASH_TIMEOUT_MS);
    if (applyTimeout) {
      return { restored: false, msg, error: `${applyTimeout}; the working tree may be partly restored, and the stash entry ${backupMeta.stashSha} is kept` };
    }
    if (applyRes.status !== 0) {
      return { restored: false, msg, error: msg || describeKill(applyRes, "git stash apply") ||`git stash apply ${backupMeta.stashSha} failed with status ${applyRes.status}` };
    }
    return { restored: true, msg, stashSha: backupMeta.stashSha };
  }

  if (backupMeta.type === "file-copy") {
    const from = backupMeta.path;
    if (!from || !fs.existsSync(from)) return { restored: false, error: "backup folder not found" };
    // Copy back into project (overwrite)
    copyRecursive(from, projectRoot);
    return { restored: true, path: from };
  }

  return { restored: false, error: "unknown backup type" };
}

/**
 * Drop the backup stash this run created, on the exec SUCCESS path.
 *
 * Selection is BY SHA EQUALITY ONLY. Dropping "the newest entry matching
 * 'rks.exec backup'" would be the same wrong-target defect as the old restore
 * fall-through, but with its consequence inverted from "restore the wrong
 * content" into "destroy someone else's content" — and git documents that
 * dropped stash entries are not recoverable through the normal safety
 * mechanisms. If no row matches the recorded SHA, this drops NOTHING.
 *
 * @returns {{ dropped: boolean, ref?: string, reason?: string, error?: string }}
 */
export function dropBackupStash(projectRoot, backupMeta) {
  if (!backupMeta || backupMeta.type !== "git-stash") {
    return { dropped: false, reason: "not-a-git-stash-backup" };
  }
  if (backupMeta.stashCreated === false) {
    return { dropped: false, reason: "no-stash-created" };
  }
  if (backupMeta.stashCreated !== true || !backupMeta.stashSha) {
    // backlog.fix.stash-ref-read-error-not-absent: unknown is not ours to drop.
    return { dropped: false, reason: "stash-created-unknown" };
  }

  const list = spawnSync("git", ["stash", "list", "--format=%gd %H"], { cwd: projectRoot, encoding: "utf8", timeout: STASH_TIMEOUT_MS });
  const listTimeout = describeTimeout(list, "git stash list", STASH_TIMEOUT_MS);
  if (listTimeout) return { dropped: false, error: listTimeout };
  if (list.status !== 0) {
    const err = (list.stderr || "").trim() || describeKill(list, "git stash list");
    return { dropped: false, error: err || `git stash list failed with status ${list.status}` };
  }

  let ref = null;
  for (const line of (list.stdout || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf(" ");
    if (sep === -1) continue;
    const gd = trimmed.slice(0, sep);
    const sha = trimmed.slice(sep + 1).trim();
    if (sha === backupMeta.stashSha) {
      ref = gd;
      break;
    }
  }

  // No row matched: the entry was already dropped, or something else moved it.
  // Drop nothing rather than guessing at a positional ref.
  if (!ref) {
    return { dropped: false, reason: "sha-not-found-in-stash-list" };
  }

  const drop = spawnSync("git", ["stash", "drop", ref], { cwd: projectRoot, encoding: "utf8", timeout: STASH_TIMEOUT_MS });
  const dropTimeout = describeTimeout(drop, "git stash drop", STASH_TIMEOUT_MS);
  if (dropTimeout) return { dropped: false, ref, error: dropTimeout };
  if (drop.status !== 0) {
    const err = (drop.stderr || drop.stdout || "").trim() || describeKill(drop, "git stash drop");
    return { dropped: false, ref, error: err || `git stash drop ${ref} failed with status ${drop.status}` };
  }
  return { dropped: true, ref };
}

/**
 * Capture the current working tree diff before cleanup.
 * Saves both staged and unstaged diffs to a diagnostics file. When one of its git commands times
 * out the diff would be incomplete, so nothing is written and `captured` is false.
 * @returns {{ captured: boolean, diffPath?: string, error?: string }}
 */
export function capturePartialDiff(projectRoot, runDir) {
  try {
    const diagDir = runDir
      ? path.join(runDir, "diagnostics")
      : path.join(projectRoot, ".rks", "exec-diagnostics");
    ensureDir(diagDir);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const diffPath = path.join(diagDir, `${ts}-partial.diff`);

    const read = (args) => {
      const res = spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", timeout: WORKTREE_TIMEOUT_MS });
      const timeout = describeTimeout(res, `git ${args.join(" ")}`, WORKTREE_TIMEOUT_MS);
      if (timeout) throw new Error(timeout);
      return res;
    };
    const unstaged = read(["diff"]);
    const staged = read(["diff", "--cached"]);
    const status = read(["status", "--short"]);

    const content = [
      `# Partial diff captured at ${new Date().toISOString()}`,
      `# Working tree status:`,
      status.stdout || "(clean)",
      "",
      "# === Unstaged changes ===",
      unstaged.stdout || "(none)",
      "",
      "# === Staged changes ===",
      staged.stdout || "(none)",
    ].join("\n");

    fs.writeFileSync(diffPath, content);
    recordRunWrite(runDir, diffPath, content);
    return { captured: true, diffPath };
  } catch (error) {
    return { captured: false, error: error.message };
  }
}

/**
 * A repo-relative path as a gitignore pattern that matches only that path: backslash-escape the
 * pattern metacharacters (\\ * ? [) and trailing spaces. A leading "!" or "#" needs no escape because
 * the caller prefixes "/" (backlog.fix.exec-dirty-tree-gate-untracked-files).
 */
function escapeGitignoreLiteral(relPath) {
  return String(relPath).replace(/[\\*?[]/g, (c) => `\\${c}`).replace(/ +$/, (sp) => sp.replace(/ /g, "\\ "));
}

/**
 * Reset working tree to match HEAD exactly.
 * Restores deleted/modified tracked files and removes untracked artifacts.
 * This is the safety net after restoreBackup — guarantees clean state.
 * @returns {{ cleaned: boolean, method: string, error?: string }}
 */
export function cleanupWorkingTree(projectRoot, { preserved = null } = {}) {
  try {
    // Restore all TRACKED files to HEAD, sparing every protected path.
    //
    // The exclusion list here previously covered only notes/. That mattered
    // more than it looked: `git clean --exclude=.rks` below spares only
    // UNTRACKED files, so a tracked, committed .rks/project.json — which is
    // what a child project has — was reverted by this checkout on every
    // rollback, silently undoing the stash restore two steps earlier.
    const checkout = spawnSync("git", ["checkout", "--", ".", ...PROTECTED_CHECKOUT_EXCLUDES], { cwd: projectRoot, encoding: "utf8", timeout: WORKTREE_TIMEOUT_MS });
    const checkoutTimeout = describeTimeout(checkout, "git checkout", WORKTREE_TIMEOUT_MS);
    if (checkoutTimeout) return { cleaned: false, method: "git-checkout", error: checkoutTimeout };
    if (checkout.status !== 0) {
      return { cleaned: false, method: "git-checkout", error: (checkout.stderr || "").trim() || describeKill(checkout, "git checkout") };
    }

    // Remove untracked files (artifacts from failed plan), sparing the same set:
    // .rks/ diagnostics and telemetry, .routekit/ runtime state, and notes/
    // story metadata from failed builds.
    // backlog.fix.exec-dirty-tree-gate-untracked-files: never delete a pre-existing untracked path the
    // gate admitted. An unreadable record skips the clean rather than guess.
    if (preserved && preserved.status === "unparseable") {
      return { cleaned: false, method: "git-checkout", error: `preserved-untracked record could not be read (${preserved.error}); git clean was skipped so no pre-existing untracked file is deleted` };
    }
    // --exclude takes gitignore patterns, so a name holding a glob metacharacter would not match its
    // own exclusion (and could spare a different file). Escape it to a literal match; the leading "/"
    // anchors it to the repo root and a trailing "/" still marks a collapsed untracked directory.
    const preservedExcludes = preserved && preserved.status === "ok" ? preserved.paths.map(p => `--exclude=/${escapeGitignoreLiteral(p)}`) : [];
    const clean = spawnSync("git", ["clean", "-fd", ...PROTECTED_PATHS.map(p => `--exclude=${p}`), ...preservedExcludes], { cwd: projectRoot, encoding: "utf8", timeout: WORKTREE_TIMEOUT_MS });
    const cleanTimeout = describeTimeout(clean, "git clean", WORKTREE_TIMEOUT_MS);
    if (cleanTimeout) return { cleaned: false, method: "git-checkout+clean", details: (clean.stdout || "").trim(), error: cleanTimeout };

    // OBSERVED, not asserted. This returned the literal `true` while never
    // consulting `clean.status`, so a failed cleanup still reported a cleaned
    // tree — and that value is now carried onto an operator-facing receipt,
    // where a wrong `cleaned` sends the operator looking in the wrong place.
    // Every sibling field here is already observation-sourced.
    return {
      cleaned: clean.status === 0,
      method: "git-checkout+clean",
      details: (clean.stdout || "").trim(),
      ...(clean.status === 0
        ? {}
        : { error: (clean.stderr || "").trim() || describeKill(clean, "git clean") || `cleanup exited ${clean.status}` }),
    };
  } catch (error) {
    return { cleaned: false, method: "git-checkout", error: error.message };
  }
}

// ── Plan write record (backlog.fix.exec-rollback-orphans-created-files) ──────────
//
// WHY THIS EXISTS. Every rollback step (the backup stash, the checkout and the clean)
// excludes PROTECTED_PATHS, deliberately: a failed build must not take the story note,
// Governor note commits, telemetry or session state with it
// (backlog.z_implemented.fix.preserve-notes-on-rollback). But a blanket path rule
// cannot tell "written by this plan" from "not written by this plan", so a plan's own
// create_file under notes/ survived rollback and deadlocked the retry with
// create_file_already_exists, and a plan's edit to an existing note survived too.
//
// The fix is PROVENANCE, not a narrower path rule. Immediately BEFORE a plan step
// writes a target, the apply path records whether the target existed and, if it did,
// a content-addressed copy of its exact prior bytes. Immediately AFTER, it records the
// hash of what the plan left on disk. rollback() then reverts only the plan's own
// protected-path writes, and only when the file still holds what the plan wrote.
//
// ONE helper, ONE record: runApplyTool (exec.mjs) and applyFixPlan (fix-planner.mjs)
// both record here, into <runDir>/apply/write-record.json. It lives in backup.mjs
// because exec.mjs imports fix-planner.mjs, so a helper in exec.mjs would be circular.
// The record is run-directory state; nothing stages or commits it.

/** Record file, relative to the run directory. */
export const WRITE_RECORD_RELATIVE_PATH = path.join("apply", "write-record.json");
/** Content-addressed pre-image store, relative to the run directory. */
export const PRE_IMAGE_RELATIVE_DIR = path.join("apply", "pre-images");

const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** The run's write-record path, or null when there is no run directory. */
export function writeRecordPath(runDir) {
  return runDir ? path.join(runDir, WRITE_RECORD_RELATIVE_PATH) : null;
}

/** Normalize a plan target into the record's key form (posix, no leading ./). */
function recordKey(target) {
  const posix = String(target).replace(/\\/g, "/");
  return path.posix.normalize(posix).replace(/^(\.\/)+/, "");
}

/**
 * Read the run's write record.
 * @returns {{ status: "absent" } | { status: "ok", record: object } | { status: "unparseable", error: string }}
 */
export function readWriteRecord(runDir) {
  return readRecordFile(writeRecordPath(runDir));
}

/** readWriteRecord for an explicit record file path (also used for rotated attempt records). */
function readRecordFile(file) {
  if (!file || !fs.existsSync(file)) return { status: "absent" };
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { status: "unparseable", error: `unreadable: ${err.message}` };
  }
  return parseRecordText(raw);
}

/** Parse write record text (already read) into { status: "ok", record } or { status: "unparseable", error }. */
function parseRecordText(raw) {
  try {
    const record = JSON.parse(raw);
    if (!record || typeof record !== "object" || !Array.isArray(record.entries)) {
      return { status: "unparseable", error: "record has no entries array" };
    }
    return { status: "ok", record };
  } catch (err) {
    return { status: "unparseable", error: err.message };
  }
}

function persistTmpPath(runDir) {
  return `${writeRecordPath(runDir)}.${process.pid}.tmp`;
}

function persistWriteRecord(runDir, record) {
  const file = writeRecordPath(runDir);
  ensureDir(path.dirname(file));
  const tmp = persistTmpPath(runDir);
  const recordBytes = `${JSON.stringify(record, null, 2)}\n`;
  fs.writeFileSync(tmp, recordBytes, "utf8");
  recordRunWrite(runDir, tmp, recordBytes);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // AC56(b): the temp file is removed and its path recorded absent before the failure propagates, so a
    // temp file left on disk is never exempt under AC52(a), whether or not the removal succeeded.
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort; the absent entry still applies */ }
    recordRunRemoval(runDir, tmp);
    throw err;
  }
  recordRunMove(runDir, tmp, file);
  // AC53: the last record value rks_exec persisted, so rollback can name rks_exec's own entries.
  const ledger = openLedger(runDir);
  if (ledger) ledger.lastRecord = JSON.parse(recordBytes);
}

/** Best-effort removal of a temp file a failed persistWriteRecord left behind. */
function removePersistTmp(runDir) {
  try { fs.rmSync(persistTmpPath(runDir), { force: true }); } catch { /* best effort */ }
}

/**
 * Stamp the CURRENT attempt's write record with the commit that completed it
 * (backlog.fix.exec-write-record-attempt-retention): record.completion = { at, commitId, fullCommitId }.
 * The stamp is evidence that the attempt committed, which lets retention prune it later.
 *
 * Best-effort and NEVER throws: it runs on the exec path after a commit, where a throw could turn
 * a successful exec into a failure. A missing or unparseable record, or a failed save, is logged
 * with console.error and returned as { ok: false, error, detail }; the record is left unchanged.
 * A missing stamp only keeps the attempt unprunable, which is the safe direction.
 *
 * @param {string|null|undefined} runDir
 * @param {{ commitId?: string|null, fullCommitId?: string|null }} stamp
 * @returns {{ ok: true } | { ok: false, error: string, detail: string }}
 */
export function stampWriteRecordCompletion(runDir, { commitId = null, fullCommitId = null } = {}) {
  const fail = (error, detail) => {
    console.error(`[rks.exec] write-record completion stamp not saved (${error}): ${detail}`);
    return { ok: false, error, detail };
  };
  try {
    if (!runDir) return fail("no_run_dir", "no run directory");
    // AC53: the trust check runs first, and a trusted record is parsed from the bytes it digested.
    const trust = writeRecordTrust(runDir);
    if (trust && !trust.trusted) return fail("write_record_changed", WRITE_RECORD_CHANGED_REASON);
    const read = trust ? trust.read : readWriteRecord(runDir);
    if (read.status === "absent") return fail("write_record_absent", `no write record at ${writeRecordPath(runDir)}`);
    if (read.status === "unparseable") return fail("write_record_unparseable", read.error);
    const record = {
      ...read.record,
      completion: {
        at: new Date().toISOString(),
        commitId: typeof commitId === "string" && commitId ? commitId : null,
        fullCommitId: typeof fullCommitId === "string" && fullCommitId ? fullCommitId : null,
      },
    };
    try {
      persistWriteRecord(runDir, record);
    } catch (err) {
      removePersistTmp(runDir);
      return fail("completion_stamp_persist_failed", err?.message || String(err));
    }
    return { ok: true };
  } catch (err) {
    return fail("completion_stamp_failed", err?.message || String(err));
  }
}

function loadRecordForWrite(runDir) {
  // AC53: while the ledger holds the record, a record that changed after rks_exec wrote it is never
  // used: no plan write proceeds on it.
  const trust = writeRecordTrust(runDir);
  if (trust && !trust.trusted) {
    throw new Error(`plan write record ${writeRecordPath(runDir)}: ${WRITE_RECORD_CHANGED_REASON}; refusing to write a plan target`);
  }
  const read = trust ? trust.read : readWriteRecord(runDir);
  if (read.status === "absent") return { version: 1, entries: [] };
  if (read.status === "unparseable") {
    // Never overwrite a record we cannot read: that would erase earlier pre-images.
    // Failing here stops the plan write, so nothing un-revertible lands on disk.
    throw new Error(`plan write record ${writeRecordPath(runDir)} is unparseable (${read.error}); refusing to write a plan target without a pre-image`);
  }
  return read.record;
}

/** Directory previous attempts' records are moved into, relative to the run directory. */
export const WRITE_RECORD_ATTEMPTS_RELATIVE_DIR = path.join("apply", "attempts");

/** A directory-name-safe label: no path separators, no colons (Windows-safe). */
function attemptLabel(raw) {
  return String(raw).replace(/[:/\\]/g, "-").replace(/^\.+/, "_");
}

/** Posix run-dir-relative path of the first candidate that exists on disk, else null. */
function observedAt(runDir, candidates) {
  for (const p of candidates) {
    if (fs.existsSync(p)) return path.relative(runDir, p).split(path.sep).join("/");
  }
  return null;
}

/**
 * How many PRUNABLE attempt directories apply/attempts/ keeps after a rotation
 * (backlog.fix.exec-write-record-attempt-retention). Non-prunable directories and the directory the
 * rotation just created are kept on top of these and never count against the limit.
 */
export const WRITE_RECORD_ATTEMPTS_KEEP = 10;

/** True when dir is absent, or is a directory with no entries. Anything else counts as non-empty. */
function isAbsentOrEmptyDir(dir) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch (err) { return Boolean(err && err.code === "ENOENT"); }
  if (!stat.isDirectory()) return false;
  try { return fs.readdirSync(dir).length === 0; } catch { return false; }
}

/**
 * Fail-closed prunable test for one rotated attempt directory. Prunable ONLY when its record parses
 * AND (a) entries is empty with no pre-images, or (b) a persisted revertOutcome has an empty
 * leftBehind, or (c) a persisted completion names a commit. Everything else (no record, unparseable
 * record, leftBehind not empty, no outcome evidence, stray pre-images) is kept.
 * Returns { at } (ms, for ordering) when prunable, else null.
 */
function prunableAttempt(dir) {
  const read = readRecordFile(path.join(dir, path.basename(WRITE_RECORD_RELATIVE_PATH)));
  if (read.status !== "ok") return null;
  const record = read.record;
  const noPreImages = isAbsentOrEmptyDir(path.join(dir, path.basename(PRE_IMAGE_RELATIVE_DIR)));
  const emptyAttempt = record.entries.length === 0 && noPreImages;
  const outcome = record.revertOutcome;
  const cleanRevert = Boolean(outcome && typeof outcome === "object" && Array.isArray(outcome.leftBehind) && outcome.leftBehind.length === 0);
  // A persisted revert that left files behind (or an outcome we cannot read as clean) means the
  // pre-images may be the ONLY copy of pre-run bytes: never prunable, whatever else the record says.
  if (outcome !== undefined && !cleanRevert) return null;
  const completion = record.completion;
  const committed = Boolean(completion && typeof completion === "object" && typeof completion.commitId === "string" && completion.commitId);
  if (!emptyAttempt && !cleanRevert && !committed) return null;
  let at = typeof record.startedAt === "string" ? Date.parse(record.startedAt) : NaN;
  if (!Number.isFinite(at)) at = fs.statSync(dir).mtimeMs;
  return { at };
}

/**
 * After a successful rotation, prune apply/attempts/ to the WRITE_RECORD_ATTEMPTS_KEEP most recent
 * PRUNABLE directories (ordered by the record's startedAt, falling back to directory mtime). The
 * directory this rotation just created (keepLabel) is never a candidate. NEVER throws: any failure
 * is logged with console.warn and the directory stays.
 */
function pruneAttempts(runDir, keepLabel) {
  const attemptsDir = path.join(runDir, WRITE_RECORD_ATTEMPTS_RELATIVE_DIR);
  try {
    const candidates = [];
    for (const name of fs.readdirSync(attemptsDir)) {
      if (name === keepLabel) continue;
      const dir = path.join(attemptsDir, name);
      try {
        if (!fs.lstatSync(dir).isDirectory()) continue;
        const prunable = prunableAttempt(dir);
        if (prunable) candidates.push({ name, dir, at: prunable.at });
      } catch (err) {
        console.warn(`[rks.exec] write-record retention: could not assess ${dir}; kept (${err?.message || err})`);
      }
    }
    if (candidates.length <= WRITE_RECORD_ATTEMPTS_KEEP) return;
    candidates.sort((x, y) => (x.at - y.at) || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    for (const { dir } of candidates.slice(0, candidates.length - WRITE_RECORD_ATTEMPTS_KEEP)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        recordRunRemoval(runDir, dir);
      } catch (err) {
        console.warn(`[rks.exec] write-record retention: could not prune ${dir}; kept (${err?.message || err})`);
      }
    }
  } catch (err) {
    console.warn(`[rks.exec] write-record retention: pruning ${attemptsDir} failed; nothing more pruned (${err?.message || err})`);
  }
}

/** Remove dir only if it is empty: rmdirSync is non-recursive, so a non-empty dir survives. */
function removeDirIfEmpty(dir) {
  try { fs.rmdirSync(dir); } catch { /* non-empty or already gone: keep it */ }
}

/**
 * The error beginWriteRecordAttempt throws when rotation fails
 * (backlog.fix.exec-write-record-rotation-failure-diagnostics). It keeps the original error as
 * `cause` and states, as posix run-dir-relative paths observed after the failure, where the
 * record (`recordAt`) and the pre-image store (`preImagesAt`) are; null means not present.
 */
function rotationFailure(runDir, cause, step, { recordAt, preImagesAt }) {
  const where = (p) => (p === null ? "none" : p);
  const err = new Error(
    `beginWriteRecordAttempt: rotation failed while ${step}: ${cause?.message ?? String(cause)}. ` +
      `Write record is at: ${where(recordAt)}; pre-images are at: ${where(preImagesAt)} ` +
      `(relative to run dir ${runDir})`,
    { cause },
  );
  err.recordAt = recordAt;
  err.preImagesAt = preImagesAt;
  if (cause && typeof cause === "object" && cause.code) err.code = cause.code;
  return err;
}

/**
 * Begin a new exec attempt's write record (backlog.fix.exec-write-record-attempt-scope).
 *
 * The record is run-directory state, and one run directory can see several rks_exec
 * calls. A record carried over from a previous attempt would make rollback write back
 * that attempt's stale pre-image, or delete a file that attempt created and the operator
 * kept. So each attempt starts from a clean record.
 *
 * Any existing record and pre-image store are MOVED (never deleted) into
 * apply/attempts/<label>/, where <label> is the prior record's attemptId or, for a record
 * without one, `pre-attempt-<ISO timestamp>` with `:` and `.` written as `-`. A colliding label
 * gets a numeric suffix; an existing directory is never written into. Then a fresh
 * record { version: 1, attemptId, startedAt, entries: [] } is written atomically.
 *
 * backlog.fix.exec-write-record-attempt-retention: an empty record (parses, entries [], no or an
 * empty pre-image store) is overwritten in place, not rotated (rotatedTo null). After a rotation,
 * apply/attempts/ is pruned to the WRITE_RECORD_ATTEMPTS_KEEP most recent prunable directories
 * (see prunableAttempt); the directory just created is never pruned and pruning never throws.
 *
 * No-op returning null when runDir is falsy. THROWS when the rotation or the fresh write
 * fails: the caller must not write a plan target with a record it could not reset. A rotation
 * failure throws an Error with the original error as `cause` and `recordAt` / `preImagesAt`
 * naming where those pieces were observed afterwards; an attempt directory left empty by the
 * failure is removed non-recursively, and a non-empty one is kept.
 *
 * @param {string|null|undefined} runDir
 * @param {{ attemptId: string }} opts
 * @returns {{ attemptId: string, rotatedTo: string|null } | null}
 */
export function beginWriteRecordAttempt(runDir, { attemptId } = {}) {
  if (!runDir) return null;
  if (typeof attemptId !== "string" || !attemptId) {
    throw new Error("beginWriteRecordAttempt: attemptId must be a non-empty string");
  }
  const recordFile = writeRecordPath(runDir);
  const preDir = path.join(runDir, PRE_IMAGE_RELATIVE_DIR);
  const hasRecord = fs.existsSync(recordFile);
  const hasPreImages = fs.existsSync(preDir);

  // backlog.fix.exec-write-record-attempt-retention (Part 1): an EMPTY record (parses, entries [],
  // no pre-image store or an empty one) carries nothing a rollback could need, so it is overwritten
  // in place instead of rotated. An unparseable record is never overwritten: it still rotates.
  const overwriteInPlace = hasRecord
    && (() => {
      const prior = readWriteRecord(runDir);
      return prior.status === "ok" && prior.record.entries.length === 0;
    })()
    && isAbsentOrEmptyDir(preDir);

  let rotatedTo = null;
  let rotatedLabel = null;
  if (!overwriteInPlace && (hasRecord || hasPreImages)) {
    let priorId = null;
    if (hasRecord) {
      const prior = readWriteRecord(runDir);
      if (prior.status === "ok" && typeof prior.record.attemptId === "string" && prior.record.attemptId) {
        priorId = prior.record.attemptId;
      }
    }
    // Run-directory style timestamp: `:` and `.` become `-` (legal in every filename).
    const baseLabel = attemptLabel(priorId ?? `pre-attempt-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    const attemptsDir = path.join(runDir, WRITE_RECORD_ATTEMPTS_RELATIVE_DIR);
    fs.mkdirSync(attemptsDir, { recursive: true });
    let label = baseLabel;
    let dest = path.join(attemptsDir, label);
    for (let n = 2; fs.existsSync(dest); n += 1) {
      label = `${baseLabel}-${n}`;
      dest = path.join(attemptsDir, label);
    }
    // mkdirSync without recursive fails if dest appeared meanwhile: never merge into it.
    fs.mkdirSync(dest);
    const movedRecord = path.join(dest, path.basename(recordFile));
    const movedPreDir = path.join(dest, path.basename(preDir));
    if (hasRecord) {
      try {
        fs.renameSync(recordFile, movedRecord);
        recordRunMove(runDir, recordFile, movedRecord);
      } catch (err) {
        removeDirIfEmpty(dest);
        throw rotationFailure(runDir, err, "moving the write record", {
          recordAt: observedAt(runDir, [recordFile, movedRecord]),
          preImagesAt: hasPreImages ? observedAt(runDir, [preDir, movedPreDir]) : null,
        });
      }
    }
    if (hasPreImages) {
      try {
        fs.renameSync(preDir, movedPreDir);
        recordRunMove(runDir, preDir, movedPreDir);
      } catch (err) {
        // Keep the record next to its pre-images: put it back before failing.
        if (hasRecord) {
          // If this also fails, the record stays (intact) under dest; the error below says so.
          try { fs.renameSync(movedRecord, recordFile); recordRunMove(runDir, movedRecord, recordFile); } catch { /* reported via recordAt */ }
        }
        // Report where each piece OBSERVABLY is now, not where it was meant to go.
        const recordAt = hasRecord ? observedAt(runDir, [recordFile, movedRecord]) : null;
        const preImagesAt = observedAt(runDir, [preDir, movedPreDir]);
        removeDirIfEmpty(dest);
        throw rotationFailure(runDir, err, "moving the pre-image store", { recordAt, preImagesAt });
      }
    }
    rotatedTo = path.join(WRITE_RECORD_ATTEMPTS_RELATIVE_DIR, label).split(path.sep).join("/");
    rotatedLabel = label;
  }

  persistWriteRecord(runDir, { version: 1, attemptId, startedAt: new Date().toISOString(), entries: [] });
  // Retention runs only after a successful rotation and the fresh write; it never throws.
  if (rotatedLabel !== null) pruneAttempts(runDir, rotatedLabel);
  return { attemptId, rotatedTo };
}

/**
 * Record a target's pre-image BEFORE a plan step writes it. The FIRST pre-image for a
 * target wins: a later write (another step, or a fix plan) leaves it untouched, so
 * rollback restores the true pre-run state. No-op when runDir is absent.
 * Throws when the record cannot be written, so the caller does not write unrecorded.
 *
 * @param {string} projectRoot
 * @param {string|null|undefined} runDir
 * @param {string} target plan target, relative to projectRoot
 * @param {{ source?: string }} [opts]
 */
export function recordPlanPreImage(projectRoot, runDir, target, { source = "plan" } = {}) {
  if (!runDir || !target) return null;
  // backlog.fix.exec-write-record-hardening: the ONE path the writer also writes; throws on an
  // absolute target or one that resolves outside projectRoot, before anything is recorded.
  const absPath = resolvePlanTarget(projectRoot, target);
  const key = recordKey(target);
  const record = loadRecordForWrite(runDir);
  // lstat, as revert does: a symlink (or any non-regular file) at the target is refused here, so
  // the plan never writes through it and the record never holds a referent's bytes.
  const stat = lstatOrNull(absPath);
  if (stat && !stat.isFile()) {
    throw new Error(`plan target ${target} is not a regular file (symlink, directory or special file); refusing to record or write through it`);
  }
  const existing = record.entries.find((e) => e && e.target === key);
  if (existing) return existing;

  let entry;
  if (stat) {
    const bytes = fs.readFileSync(absPath);
    const preImageHash = sha256(bytes);
    const preDir = path.join(runDir, PRE_IMAGE_RELATIVE_DIR);
    ensureDir(preDir);
    const prePath = path.join(preDir, preImageHash);
    if (!fs.existsSync(prePath)) {
      fs.writeFileSync(prePath, bytes);
      recordRunWrite(runDir, prePath, bytes);
    }
    entry = { target: key, existed: true, preImageHash, postExists: null, postHash: null, source, recordedAt: new Date().toISOString() };
  } else {
    entry = { target: key, existed: false, preImageHash: null, postExists: null, postHash: null, source, recordedAt: new Date().toISOString() };
  }
  // Directories the write will have to create (they do not exist now), root-relative, deepest
  // first. The writer records BEFORE it creates any directory, so these are exactly the plan's own.
  entry.createdDirs = missingParentDirs(projectRoot, absPath);
  // The attempt this entry belongs to; revertPlanWrites never touches another attempt's entry.
  entry.attemptId = typeof record.attemptId === "string" && record.attemptId ? record.attemptId : null;
  record.entries.push(entry);
  persistWriteRecord(runDir, record);
  return entry;
}

/**
 * Record what a plan step left on disk AFTER it wrote a target. The LAST post-write
 * hash wins. A delete records postExists false and a null hash. No-op when runDir is
 * absent or the target has no pre-image entry.
 */
export function recordPlanPostWrite(projectRoot, runDir, target) {
  if (!runDir || !target) return null;
  const absPath = resolvePlanTarget(projectRoot, target);
  const key = recordKey(target);
  const record = loadRecordForWrite(runDir);
  const entry = record.entries.find((e) => e && e.target === key);
  if (!entry) return null;
  try {
    const stat = lstatOrNull(absPath);
    if (stat && !stat.isFile()) {
      throw new Error(`plan target ${target} is not a regular file (symlink, directory or special file)`);
    }
    if (stat) {
      entry.postExists = true;
      entry.postHash = sha256(fs.readFileSync(absPath));
    } else {
      entry.postExists = false;
      entry.postHash = null;
    }
    delete entry.postError;
  } catch (err) {
    // The write already happened. Persist WHY no post-write hash exists (best effort), so revert
    // reports the recording failure instead of the generic "no post-write hash" reason.
    const message = err?.message || String(err);
    entry.postExists = null;
    entry.postHash = null;
    entry.postError = message;
    entry.postRecordedAt = new Date().toISOString();
    try { persistWriteRecord(runDir, record); } catch { /* best effort; the rethrow below still stops the plan */ }
    throw new Error(`post-write hash recording failed for plan target ${target}: ${message}`);
  }
  entry.postRecordedAt = new Date().toISOString();
  persistWriteRecord(runDir, record);
  return entry;
}

/** lstat that returns null for a missing path and throws for any other failure. */
function lstatOrNull(absPath) {
  try {
    return fs.lstatSync(absPath);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

/** Parent directories of absPath that do not exist yet, root-relative posix, deepest first. */
function missingParentDirs(projectRoot, absPath) {
  const rootAbs = path.resolve(projectRoot);
  const dirs = [];
  let dir = path.dirname(absPath);
  while (dir !== rootAbs && dir.startsWith(`${rootAbs}${path.sep}`) && lstatOrNull(dir) === null) {
    dirs.push(path.relative(rootAbs, dir).split(path.sep).join("/"));
    dir = path.dirname(dir);
  }
  return dirs;
}

/**
 * Resolve a plan / fix-plan target to the ONE absolute path both the writer and the write record
 * use (backlog.fix.exec-write-record-hardening). Throws, with the target in the message, for an
 * empty target, an absolute target (inside or outside the root), and a target whose lexical
 * resolution or the realpath of its nearest existing ancestor leaves projectRoot.
 *
 * @param {string} projectRoot
 * @param {string} target plan target, relative to projectRoot
 * @returns {string} path.resolve(projectRoot, target)
 */
export function resolvePlanTarget(projectRoot, target) {
  if (typeof target !== "string" || !target.trim()) {
    throw new Error(`plan target ${JSON.stringify(target)} is empty; refused`);
  }
  if (path.isAbsolute(target) || path.win32.isAbsolute(target)) {
    throw new Error(`plan target ${target} is an absolute path; a plan target must be relative to the project root. Refused, nothing written`);
  }
  const resolved = resolveInsideRoot(projectRoot, target);
  if (!resolved) {
    throw new Error(`plan target ${target} resolves outside the project root (lexically or through a symlinked ancestor); refused, nothing written`);
  }
  // backlog.fix.exec-write-record-revert-and-containment-followups (e): the resolver itself refuses a
  // target that exists and is not a regular file (symlink, directory, special file), so a standalone
  // caller with no runDir never writes through one. An ABSENT target is still accepted (post-write
  // after delete_file). The record helpers keep their own checks as defense in depth.
  const stat = lstatOrNull(resolved.abs);
  if (stat && !stat.isFile()) {
    throw new Error(`plan target ${target} is not a regular file (symlink, directory or special file); refusing to record or write through it`);
  }
  return resolved.abs;
}

/**
 * First existing ancestor of absPath (absPath itself when it exists). Existence is tested with
 * lstat, so a dangling symlink counts as existing and becomes the anchor: realpath then throws on
 * it and the target is refused (backlog.fix.exec-write-record-revert-and-containment-followups (b)).
 */
function nearestExisting(absPath) {
  let p = absPath;
  while (lstatOrNull(p) === null) {
    const parent = path.dirname(p);
    if (parent === p) return p;
    p = parent;
  }
  return p;
}

/**
 * Resolve a recorded target and confirm it stays inside projectRoot, following any
 * symlinked ancestor. Returns { abs, rel } or null when it escapes.
 */
function escapes(rel) {
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function resolveInsideRoot(projectRoot, target) {
  let rootReal;
  try { rootReal = fs.realpathSync(projectRoot); } catch { rootReal = path.resolve(projectRoot); }
  const abs = path.resolve(projectRoot, String(target));
  const lexicalRel = path.relative(path.resolve(projectRoot), abs);
  if (!lexicalRel || escapes(lexicalRel)) return null;
  let anchorReal;
  try { anchorReal = fs.realpathSync(nearestExisting(path.dirname(abs))); } catch { return null; }
  const anchorRel = path.relative(rootReal, anchorReal);
  if (escapes(anchorRel)) return null;
  return { abs, rel: lexicalRel.split(path.sep).join("/") };
}

/**
 * After revert, remove the directories the plan created to hold the files it reverted (the
 * createdDirs of every reverted existed-false entry, collected by revertPlanWrites), in ONE pass,
 * deduped and deepest first (most path segments first), so a directory shared by several entries
 * and nested new directories are removed once all their plan files are gone. A directory is removed ONLY when it is relative, resolves
 * inside projectRoot, is a real directory (not a symlink) and is empty: rmdirSync never removes a
 * non-empty directory. A skipped directory is not a failure and is not reported. Directories that
 * existed before the run are never in createdDirs, so they are never candidates.
 */
function removeEmptyCreatedDirs(projectRoot, dirList) {
  const unique = [...new Set((Array.isArray(dirList) ? dirList : []).filter((d) => typeof d === "string" && d))];
  const depth = (d) => d.replace(/\\/g, "/").split("/").filter(Boolean).length;
  unique.sort((a, b) => depth(b) - depth(a));
  for (const dir of unique) {
    if (path.isAbsolute(dir)) continue;
    const resolved = resolveInsideRoot(projectRoot, dir);
    if (!resolved) continue;
    let stat;
    try { stat = fs.lstatSync(resolved.abs); } catch { continue; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    try { fs.rmdirSync(resolved.abs); } catch { /* not empty, or not removable: keep it */ }
  }
}

function isUnderProtectedPath(rel) {
  const first = rel.split("/")[0];
  return PROTECTED_PATHS.includes(first);
}

/**
 * Revert the plan's OWN writes under PROTECTED_PATHS from the run's write record.
 *
 * Per recorded protected target:
 *   - already at its pre-run state (absent for a created file, pre-image bytes for a
 *     modified or deleted one): counted as reverted, not written;
 *   - still holding what the plan wrote (post-write hash, or absent after a delete):
 *     reverted (delete a created file, write back / re-create the pre-image bytes);
 *   - anything else: NOT touched; listed in leftBehind with the reason.
 * A pre-image that is missing, unreadable or fails its integrity check is never
 * substituted (never HEAD, never a guess): the file is listed in leftBehind.
 * Targets outside PROTECTED_PATHS are skipped (the backup restore and
 * cleanupWorkingTree own them). Files the record does not list are never read,
 * written or deleted.
 *
 * No runDir, or no record: a no-op with an empty leftBehind.
 *
 * On a parseable record the outcome is saved into it as revertOutcome { at, reverted, leftBehind }
 * (best-effort; on failure outcomePersistError { error, detail } is added to the return value).
 *
 * @returns {{ reverted: string[], leftBehind: Array<{ path: string, reason: string }>, recordStatus: string, outcomePersistError?: { error: string, detail: string } }}
 */
export function revertPlanWrites(projectRoot, runDir, { preserved = [] } = {}) {
  const reverted = [];
  const leftBehind = [];
  if (!runDir) return { reverted, leftBehind, recordStatus: "no_run_dir" };
  // AC53: one read. A trusted record is parsed from the bytes its digest was checked on; an untrusted one
  // is read only to name the targets it lists (nothing is reverted from it).
  const trust = writeRecordTrust(runDir);
  const read = trust?.trusted ? trust.read : readWriteRecord(runDir);
  // AC53: a record that changed after rks_exec wrote it is not trusted. Nothing is reverted from it and
  // nothing is saved into it. leftBehind: the record path; then each target of rks_exec's own record
  // (the copy held in memory) that rollback would have reverted; then, when the changed record parses,
  // each target inside the root that rollback would have considered and only the changed record lists.
  if (trust && !trust.trusted) {
    const file = writeRecordPath(runDir);
    const recordRel = path.relative(projectRoot, file);
    leftBehind.push({
      path: recordRel && !escapes(recordRel) ? recordRel.split(path.sep).join("/") : file,
      reason: WRITE_RECORD_CHANGED_REASON,
    });
    const considered = (target) => {
      if (typeof target !== "string" || !target) return null;
      const resolved = resolveInsideRoot(projectRoot, target);
      if (!resolved) return null;
      if (!isUnderProtectedPath(resolved.rel) && !preserved.some((e) => untrackedEntryCovers(e, resolved.rel))) return null;
      return resolved.rel;
    };
    const ownEntries = Array.isArray(trust.own?.entries) ? trust.own.entries : [];
    const ownTargets = new Set();
    for (const entry of ownEntries) {
      const rel = considered(entry?.target);
      if (!rel || ownTargets.has(rel)) continue;
      ownTargets.add(rel);
      leftBehind.push({ path: rel, reason: "not reverted because the write record changed after rks_exec wrote it" });
    }
    if (read.status === "ok") {
      const named = new Set();
      for (const entry of read.record.entries) {
        const rel = considered(entry?.target);
        if (!rel || ownTargets.has(rel) || named.has(rel)) continue;
        named.add(rel);
        leftBehind.push({ path: rel, reason: "named only by the changed write record; rks_exec did not write it, and it was not touched" });
      }
    }
    return { reverted, leftBehind, recordStatus: "changed" };
  }
  if (read.status === "absent") return { reverted, leftBehind, recordStatus: "absent" };
  if (read.status === "unparseable") {
    const file = writeRecordPath(runDir);
    const rel = path.relative(projectRoot, file);
    leftBehind.push({
      path: rel && !escapes(rel) ? rel.split(path.sep).join("/") : file,
      reason: `write record could not be parsed (${read.error}); no plan-written protected file was reverted, so any the plan wrote are still on disk`,
    });
    return { reverted, leftBehind, recordStatus: "unparseable" };
  }

  const recordAttemptId = typeof read.record.attemptId === "string" && read.record.attemptId ? read.record.attemptId : null;
  // backlog.fix.exec-write-record-revert-and-containment-followups (a): createdDirs of every
  // existed-false entry this call counted as reverted (atPostWrite deletes AND atPreRun already-absent
  // files). Never collected from a leftBehind or other-attempt entry. Cleaned once, after the loop.
  const cleanupDirs = [];
  const collectCreatedDirs = (entry) => {
    if (Array.isArray(entry.createdDirs)) cleanupDirs.push(...entry.createdDirs);
  };
  for (const entry of read.record.entries) {
    const target = entry && typeof entry.target === "string" ? entry.target : null;
    if (!target) {
      leftBehind.push({ path: String(entry?.target ?? "(missing target)"), reason: "write-record entry has no target; not reverted" });
      continue;
    }
    const resolved = resolveInsideRoot(projectRoot, target);
    if (!resolved) {
      leftBehind.push({ path: target, reason: "write-record target resolves outside the project root; refused, not touched" });
      continue;
    }
    if (!isUnderProtectedPath(resolved.rel) && !preserved.some((e) => untrackedEntryCovers(e, resolved.rel))) continue;
    const { abs, rel } = resolved;

    // Defense in depth (backlog.fix.exec-write-record-attempt-scope): an entry stamped by a
    // DIFFERENT exec attempt describes bytes that attempt saw, not this one. Never revert it.
    if (typeof entry.attemptId === "string" && entry.attemptId && entry.attemptId !== recordAttemptId) {
      leftBehind.push({
        path: rel,
        reason: `write-record entry belongs to exec attempt ${entry.attemptId}, not the current attempt ${recordAttemptId}; not touched`,
      });
      continue;
    }

    try {
      // Pre-run state.
      let preBytes = null;
      if (entry.existed === true) {
        if (typeof entry.preImageHash !== "string" || !SHA256_HEX.test(entry.preImageHash)) {
          leftBehind.push({ path: rel, reason: "pre-image missing from the write record; not reverted (never restored from HEAD)" });
          continue;
        }
        const prePath = path.join(runDir, PRE_IMAGE_RELATIVE_DIR, entry.preImageHash);
        try {
          preBytes = fs.readFileSync(prePath);
        } catch (err) {
          leftBehind.push({ path: rel, reason: `pre-image missing or unreadable (${err.code || err.message}); not reverted (never restored from HEAD)` });
          continue;
        }
        if (sha256(preBytes) !== entry.preImageHash) {
          leftBehind.push({ path: rel, reason: "pre-image failed its integrity check; not reverted (never restored from HEAD)" });
          continue;
        }
      } else if (entry.existed !== false) {
        leftBehind.push({ path: rel, reason: "write-record entry does not say whether the file existed before the run; not reverted" });
        continue;
      }

      // Current state.
      let currentHash = null;
      let stat = null;
      try { stat = fs.lstatSync(abs); } catch { stat = null; }
      if (stat && !stat.isFile()) {
        leftBehind.push({ path: rel, reason: "target is no longer a regular file; not touched" });
        continue;
      }
      const currentExists = Boolean(stat);
      if (currentExists) currentHash = sha256(fs.readFileSync(abs));

      // Already at the pre-run state: counted, not written.
      const atPreRun = entry.existed === false ? !currentExists : (currentExists && currentHash === entry.preImageHash);
      if (atPreRun) {
        if (entry.existed === false) collectCreatedDirs(entry);
        reverted.push(rel);
        continue;
      }

      // Still what the plan wrote: revert.
      const hasPost = entry.postExists === true || entry.postExists === false;
      const atPostWrite = hasPost && (entry.postExists === false
        ? !currentExists
        : (currentExists && typeof entry.postHash === "string" && currentHash === entry.postHash));
      if (atPostWrite) {
        if (entry.existed === false) {
          fs.rmSync(abs, { force: true });
          collectCreatedDirs(entry);
        } else {
          ensureDir(path.dirname(abs));
          fs.writeFileSync(abs, preBytes);
        }
        reverted.push(rel);
        continue;
      }

      const postError = typeof entry.postError === "string" && entry.postError ? entry.postError : null;
      leftBehind.push({
        path: rel,
        reason: hasPost
          ? "changed after the plan wrote it (content matches neither the plan's post-write hash nor its pre-run state); not touched"
          : postError
            ? `post-write hash recording failed (${postError}); not touched`
            : "no post-write hash was recorded and the content differs from its pre-run state; not touched",
      });
    } catch (err) {
      leftBehind.push({ path: rel, reason: `revert failed: ${err.message}` });
    }
  }

  // One deferred cleanup pass (before the outcome persist). It never changes reverted / leftBehind:
  // a directory it skips is not a failure and is not reported.
  removeEmptyCreatedDirs(projectRoot, cleanupDirs);

  // backlog.fix.exec-write-record-attempt-retention: persist how this revert ended into the
  // attempt's own record, so retention can tell a clean revert (prunable) from one that left files
  // behind (never prunable). Best-effort: a failed save is logged, never thrown, and the observed
  // reverted / leftBehind are returned unchanged with outcomePersistError beside them. The live
  // record then has no revertOutcome, which counts as "no evidence" and keeps the attempt.
  try {
    persistWriteRecord(runDir, { ...read.record, revertOutcome: { at: new Date().toISOString(), reverted, leftBehind } });
  } catch (err) {
    removePersistTmp(runDir);
    const detail = err?.message || String(err);
    console.error(`[rks.exec] revert outcome not saved to the write record (attempt stays unprunable): ${detail}`);
    return { reverted, leftBehind, recordStatus: "ok", outcomePersistError: { error: "revert_outcome_persist_failed", detail } };
  }
  return { reverted, leftBehind, recordStatus: "ok" };
}
