/**
 * backlog.fix.phase-repair-approval-signer-passes-secret-scan, AC 4.
 *
 * Measures the real gitleaks scanner, with this repository's own .gitleaks.toml, against the
 * enforcement_approval_by line rks_phase_repair writes. A throwaway git repo stages a story note
 * under notes/ (a path .gitleaks.toml does not allowlist) carrying the NEW value, which must pass,
 * or the OLD value, which must be refused. The refused OLD value is the positive control: it shows
 * the scanner and config really fire on the old rendering, so the passing NEW value is a
 * measurement and not a blind scan.
 *
 * Determinism. gitleaks drops a generic-api-key finding whose secret contains any default stop
 * word, compared as a lowercase substring (gitleaks v8.30.1, config/allowlist.go ContainsStopWord;
 * the list is cmd/generate/config/rules/stopwords.go). A fully random base64 fingerprint spells
 * one of those short words now and then, and the OLD line then passes, so a positive control built
 * on such a fingerprint is chance, not a measurement. Control fingerprints here are drawn from the
 * digits 1-9 and the consonants b c d f g j k q v w z in both cases: no vowel, no y, no zero, no
 * plus and no slash (older generic regexes stop at plus and slash), chosen so that no stop word is
 * expected to be spelled in it. The control draws are also derived at run time from a fixed
 * per-run seed, so the same three control fingerprints are scanned in every process: if one ever
 * did hold a stop word, the test would fail the same way every time instead of now and then. The
 * NEW line must pass for any fingerprint, so it is scanned with a control fingerprint and with a
 * fully random one.
 *
 * Environment. git and gitleaks run with every inherited GIT_* and GITLEAKS_* variable removed,
 * HOME set to an empty temp dir, GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL set to the null
 * device, so the staged diff the scanner reads is the same whichever process launched vitest.
 *
 * The scanner is the rks-provisioned copy under <git-common-dir>/rks-tools/gitleaks/, else
 * gitleaks on PATH. Its path and version are printed and named in every failure message. With no
 * scanner the test skips and the skip note names the missing scanner; a skipped run observes
 * nothing and does not satisfy AC 4.
 *
 * The note is produced with spliceNoteFrontmatter, the serializer the repair handler uses. Every
 * fingerprint-shaped value is built at run time (control values from a fixed seed, the others from random values). Temp dirs only; the real
 * repository is read only for its .gitleaks.toml path and its git common dir. Every spawn passes
 * an explicit timeout.
 */
import { describe, it, expect, afterEach, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spliceNoteFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";

const SPAWN_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 180_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CONFIG = path.join(REPO_ROOT, ".gitleaks.toml");
const PINNED_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "scripts", "gitleaks-pin.json"), "utf8")).version;
const NOTE_REL = "notes/backlog.fix.signer-sample.md";
const RUNS = 3;
const FINGERPRINT_CHARS = 43;
const CONSONANTS = "bcdfgjkqvwz";
const CONTROL_ALPHABET = "123456789" + CONSONANTS + CONSONANTS.toUpperCase();
const OUTPUT_TAIL_CHARS = 1500;

const SCAN_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "signer-scan-home-")));
afterAll(() => fs.rmSync(SCAN_HOME, { recursive: true, force: true }));

/** process.env minus every GIT_* and GITLEAKS_* variable, with an empty HOME and no global or system git config. */
function cleanEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("GIT_") || name.startsWith("GITLEAKS_")) continue;
    env[name] = value;
  }
  env.HOME = SCAN_HOME;
  env.XDG_CONFIG_HOME = path.join(SCAN_HOME, ".config");
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = os.devNull;
  return env;
}
const ENV = cleanEnv();

/** The rks-provisioned scanner under the git common dir, else gitleaks on PATH, else null. */
function locateScanner() {
  // The cleaned environment first; the inherited one only if git refuses the real repo without it
  // (for example a safe.directory entry in the user's global config), so a present scanner is
  // never missed because of the clean-up. The scans themselves always use the cleaned environment.
  for (const env of [ENV, process.env]) {
    const common = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: REPO_ROOT, env, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
    const commonDir = common.status === 0 ? String(common.stdout).trim() : "";
    if (!commonDir) continue;
    const dir = path.join(path.resolve(REPO_ROOT, commonDir), "rks-tools", "gitleaks");
    for (const name of ["gitleaks", "gitleaks.exe"]) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    break;
  }
  const onPath = spawnSync("gitleaks", ["version"], { env: ENV, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
  return onPath.status === 0 ? "gitleaks" : null;
}
const SCANNER = locateScanner();

/** The located scanner's own version output, recorded so a run says which scanner it measured. */
function scannerVersion() {
  if (!SCANNER) return null;
  const r = spawnSync(SCANNER, ["version"], { env: ENV, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
  return r.status === 0 ? String(r.stdout).trim() : `unknown (exit ${r.status})`;
}
const SCANNER_VERSION = scannerVersion();
const SKIP_NOTE =
  "no gitleaks scanner found under <git-common-dir>/rks-tools/gitleaks/ or on PATH; run this test where the scanner is present";

/** Shannon entropy of a string, in bits per character (the measure gitleaks applies to a secret). */
function shannonEntropy(text) {
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) || 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** A fully random signer fingerprint in the ssh-keygen -l form: SHA256: plus unpadded base64, which may hold plus and slash. */
function randomFingerprint() {
  return "SHA256:" + crypto.createHash("sha256").update(crypto.randomBytes(32)).digest("base64").replace(/=+$/, "");
}

/**
 * The control fingerprint for one run: SHA256: plus 43 characters of CONTROL_ALPHABET, holding a
 * digit and a letter, with at least 4 bits of entropy per character. The characters are derived at
 * run time from a fixed per-run seed, so every process scans the same control fingerprints and
 * whether the OLD line is refused never depends on a random draw.
 */
function controlFingerprint(run) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    let body = "";
    for (let block = 0; body.length < FINGERPRINT_CHARS; block++) {
      const bytes = crypto.createHash("sha256").update(`signer-scan-control:${run}:${attempt}:${block}`).digest();
      for (const byte of bytes) {
        if (body.length < FINGERPRINT_CHARS) body += CONTROL_ALPHABET[byte % CONTROL_ALPHABET.length];
      }
    }
    if (/[1-9]/.test(body) && /[A-Za-z]/.test(body) && shannonEntropy(body) >= 4) return "SHA256:" + body;
  }
  throw new Error("could not draw a control fingerprint in 1000 attempts");
}
const newValue = (fp) => `${fp} (signer of the verified routekit phase approve signature)`;
const oldValue = (fp) => `security key ${fp} (verified signature from routekit phase approve)`;

const roots = [];
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

const tail = (text) => String(text).slice(-OUTPUT_TAIL_CHARS);

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

/** Stage a story note carrying `value` as enforcement_approval_by in a fresh repo and run the scan the pre-commit hook runs. */
function scanStagedNote(value) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "signer-scan-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "staging"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(root, "README.md"), "scan fixture\n");
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-q", "--no-verify", "-m", "chore: base"]);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  const base = '---\nid: "backlog.fix.signer-sample"\ntitle: "T"\nphase: "integrated"\n---\n\n## Problem\n\nbody\n';
  const note = spliceNoteFrontmatter(base, { enforcement_approval_by: value });
  fs.writeFileSync(path.join(root, NOTE_REL), note);
  git(root, ["add", NOTE_REL]);
  const r = spawnSync(SCANNER, ["protect", "--staged", "--config", CONFIG, "--exit-code", "1"], {
    cwd: root,
    env: ENV,
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
  });
  return { status: r.status, error: r.error ? String(r.error) : null, note: String(note), out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("phase repair approval signer line against the real secret scanner", () => {
  it("the real gitleaks scan passes a staged note carrying the new enforcement_approval_by line and refuses the old one", (ctx) => {
    if (!SCANNER) {
      console.warn(`[signer-scan] skipped: ${SKIP_NOTE}`);
      ctx.skip(SKIP_NOTE);
    }
    console.info(`[signer-scan] scanner: ${SCANNER}; version: ${SCANNER_VERSION}; pinned: ${PINNED_VERSION}`);
    const expected = {
      newControlStatus: 0,
      newControlError: null,
      newControlCarriesFingerprint: true,
      newControlClean: true,
      newRandomStatus: 0,
      newRandomError: null,
      newRandomCarriesFingerprint: true,
      newRandomClean: true,
      oldStatus: 1,
      oldError: null,
      oldCarriesFingerprint: true,
      oldLeaksFound: true,
    };
    const failures = [];
    let runsObserved = 0;
    for (let run = 1; run <= RUNS; run++) {
      const control = controlFingerprint(run);
      const random = randomFingerprint();
      const newControl = scanStagedNote(newValue(control));
      const newRandom = scanStagedNote(newValue(random));
      const old = scanStagedNote(oldValue(control));
      const observed = {
        newControlStatus: newControl.status,
        newControlError: newControl.error,
        newControlCarriesFingerprint: newControl.note.includes(control),
        newControlClean: /no leaks found/i.test(newControl.out),
        newRandomStatus: newRandom.status,
        newRandomError: newRandom.error,
        newRandomCarriesFingerprint: newRandom.note.includes(random),
        newRandomClean: /no leaks found/i.test(newRandom.out),
        oldStatus: old.status,
        oldError: old.error,
        oldCarriesFingerprint: old.note.includes(control),
        oldLeaksFound: /leaks found: [1-9]/i.test(old.out),
      };
      runsObserved += 1;
      const differing = Object.keys(expected).filter((field) => observed[field] !== expected[field]);
      if (differing.length > 0) {
        failures.push({
          run,
          differing,
          observed,
          scanner: SCANNER,
          version: SCANNER_VERSION,
          pinned: PINNED_VERSION,
          control,
          random,
          newControlOut: tail(newControl.out),
          newRandomOut: tail(newRandom.out),
          oldOut: tail(old.out),
        });
      }
    }
    expect(runsObserved).toBe(RUNS);
    // The message carries every failing run in full, so a truncated diff still names the field.
    expect(failures, JSON.stringify(failures)).toEqual([]);
  }, TEST_TIMEOUT_MS);
});
