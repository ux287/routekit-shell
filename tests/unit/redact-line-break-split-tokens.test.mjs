/**
 * backlog.fix.redact-line-break-split-tokens
 *
 * The five prefixed token rules (Anthropic sk-ant-, OpenAI-style sk-, GitHub ghp_/gho_/ghu_/ghs_/ghr_ and
 * github_pat_, and OpenAI sk-proj-/sk-svcacct-/sk-admin- from backlog.fix.redact-credential-shape-rules R4)
 * must match across a break of the story's line-break set (LF, CRLF, CR, VT, FF, U+0085, U+2028, U+2029)
 * at any position inside the prefix or body, in both tiers of every source copy, and must leave every input
 * that holds no character of that set exactly as before.
 *
 * Every token is synthetic and assembled at runtime. Its body alphabet puts one of Q Z X W V J in every
 * 4-character window, and none of those letters occurs in any redaction marker or in the text around the
 * token, so a 4-character fragment in an output can only come from the token.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const COPIES = [
  path.join(REPO, "packages", "telemetry", "src", "redact.mjs"),
  path.join(REPO, "packages", "hooks", "lib", "redact.mjs"),
  path.join(REPO, "templates", "generic", ".routekit", "hooks", "lib", "redact.mjs"),
];
const TRACK_WRITE = path.join(REPO, "packages", "hooks", "system", "track-write-telemetry.mjs");
const RAG_HOOK = path.join(REPO, "packages", "hooks", "read", "enforce-rag-for-search.mjs");
const SPAWN_TIMEOUT = 15_000;

const cat = (...parts) => parts.join("");
const ALPHA = cat("QZ7", "XW3", "VJ");
const body = (n) => ALPHA.repeat(Math.ceil(n / ALPHA.length) + 1).slice(0, n);

const CLASSES = [
  { name: "anthropic", prefix: cat("sk", "-ant-"), min: 8, marker: "[REDACTED-ANTHROPIC-KEY]" },
  { name: "openai", prefix: cat("s", "k-"), min: 20, marker: "[REDACTED-KEY]" },
  ...["ghp", "gho", "ghu", "ghs", "ghr"].map((p) => ({ name: p, prefix: cat(p, "_"), min: 16, marker: "[REDACTED-GH-TOKEN]" })),
  { name: "github_pat", prefix: cat("github", "_pat_"), min: 16, marker: "[REDACTED-GH-TOKEN]" },
  // noWordBefore: R4 does not fix whether a word character may sit directly before such a key, so the AC2
  // corpus never puts one there for these three classes.
  ...["proj", "svcacct", "admin"].map((p) => ({
    name: cat("sk-", p),
    prefix: cat("sk-", p, "-"),
    min: 20,
    marker: "[REDACTED-KEY]",
    noWordBefore: true,
  })),
];
const tokenOf = (c, extra = 8) => c.prefix + body(c.min + extra);
// Non-ASCII characters are built from their code points, so the source stays ASCII and no regex literal
// holds a raw line terminator.
const NEL = String.fromCharCode(0x85);
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const NBSP = String.fromCharCode(0xa0);
// The story's line-break set; CRLF is one break.
const BREAKS = [
  ["lf", "\n"],
  ["crlf", "\r\n"],
  ["cr", "\r"],
  ["vt", "\v"],
  ["ff", "\f"],
  ["nel", NEL],
  ["ls", LS],
  ["ps", PS],
];
const LINE_BREAK = new RegExp(`[${["\n", "\r", "\v", "\f", NEL, LS, PS].join("")}]`);
const splitAt = (token, k, sep) => token.slice(0, k) + sep + token.slice(k);

// The five token rules of the pre-change redactor: packages/telemetry/src/redact.mjs at commit
// fdd1e70e2e9d286d00ad682917b5173e8a66e214 (the parent of c25201f5), in the order both of its tiers apply them.
// The "oracle binding" tests below read that file from git history and fail if this list differs from it.
const PRE_CHANGE_COMMIT = "fdd1e70e2e9d286d00ad682917b5173e8a66e214";
const CHANGE_COMMIT = "c25201f510752b31d8dc597e6ae19c4f715986e0";
const RULE_NAMES = ["ANTHROPIC_KEY", "GH_TOKEN", "GH_PAT", "OPENAI_SCOPED_KEY", "OPENAI_KEY"];
const HEAD_RULES = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED-ANTHROPIC-KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED-GH-TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED-GH-TOKEN]"],
  [/sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g, "[REDACTED-KEY]"],
  [/\bsk-[A-Za-z0-9]{20,}\b/g, "[REDACTED-KEY]"],
];
const reduceRules = (rules, s) => rules.reduce((acc, [re, marker]) => acc.replace(re, marker), s);
const headRedact = (s) => reduceRules(HEAD_RULES, s);

// Oracle drift: the [regex literal, marker] sequence a redactor source applies in both tiers, compared with an
// oracle list. Pure; every difference is named, and a source with fewer than five declarations is drift.
const RULE_NAME_ALT = RULE_NAMES.join("|");
const TIER_FUNCTIONS = ["redactString", "redactStringSecretsOnly"];

function declaredRule(source, name) {
  const m = source.match(new RegExp(`^const ${name} = (/.+/[a-z]*);`, "m"));
  return m ? m[1] : null;
}

function tierSequence(source, fn) {
  const start = source.indexOf(`export function ${fn}(`);
  if (start < 0) return null;
  const next = source.indexOf("\nexport function ", start + 1);
  const text = source.slice(start, next < 0 ? source.length : next);
  return [...text.matchAll(new RegExp(`\\.replace\\((${RULE_NAME_ALT}),\\s*"([^"]*)"\\)`, "g"))].map((m) => [m[1], m[2]]);
}

function ruleDrift(source, rules) {
  const drift = [];
  const tiers = TIER_FUNCTIONS.map((fn) => [fn, tierSequence(source, fn)]);
  for (const [fn, seq] of tiers) {
    if (!seq || seq.length !== RULE_NAMES.length) drift.push(`${fn}: applies ${seq ? seq.length : 0} of the five token rules`);
  }
  const [first, second] = tiers.map(([, seq]) => seq ?? []);
  if (JSON.stringify(first) !== JSON.stringify(second)) drift.push("the two tiers apply the token rules in different orders or with different markers");
  for (const name of RULE_NAMES) {
    if (declaredRule(source, name) === null) drift.push(`${name}: declaration missing`);
  }
  if (rules.length !== first.length) drift.push(`the oracle has ${rules.length} rules and the source applies ${first.length}`);
  let checked = 0;
  for (let i = 0; i < Math.max(rules.length, first.length); i++) {
    const [name, marker] = first[i] ?? ["<none>", "<none>"];
    const [re, oracleMarker] = rules[i] ?? [null, "<none>"];
    const expected = declaredRule(source, name);
    if (expected === null || String(re) !== expected) drift.push(`${name} at position ${i}: regex ${String(re)} differs from the source's ${expected}`);
    if (oracleMarker !== marker) drift.push(`${name} at position ${i}: marker ${oracleMarker} differs from the source's ${marker}`);
    if (expected !== null) checked++;
  }
  return { drift, checked, tiers: Object.fromEntries(tiers) };
}

// Repository topology gate, evaluated once. The pinned commits exist only where history is present. The
// published mirror is a non-shallow, parentless single-commit snapshot that ships no backlog notes, so only
// that positively detected shape skips the history-bound tests; any other repository without the history fails.
const BACKLOG_NOTE = /^backlog\..+\.md$/;

function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", ...tempHomeEnv() };
}

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: SPAWN_TIMEOUT, env: gitEnv() });
  return { status: r.status, out: typeof r.stdout === "string" ? r.stdout : "" };
}

function hasBacklogNote(dir) {
  const notes = path.join(dir, "notes");
  return fs.existsSync(notes) && fs.readdirSync(notes).some((f) => BACKLOG_NOTE.test(f));
}

function classifyTopology({ shallowStatus, shallowOut, countStatus, countOut, backlogNote }) {
  const failure = (reason) => ({ verdict: "failure", reason });
  if (shallowStatus !== 0) return failure(`the repository could not be probed: git rev-parse --is-shallow-repository exited ${shallowStatus}`);
  const shallow = String(shallowOut).trim();
  if (shallow === "true") return failure("the clone is shallow: fetch the repository's full history (fetch-depth: 0) so the pinned commits resolve");
  if (shallow !== "false") return failure(`the repository's shallow probe printed ${JSON.stringify(shallow)}`);
  if (countStatus !== 0) return failure(`the repository could not be probed: git rev-list --count HEAD exited ${countStatus}`);
  const count = String(countOut).trim();
  if (!/^\d+$/.test(count)) return failure(`the repository's commit count probe printed ${JSON.stringify(count)}`);
  if (count === "1") {
    if (backlogNote) return failure("the repository is a single-commit clone that carries backlog notes, so it is not the published mirror and lacks the history");
    return { verdict: "mirror", reason: "the repository is the published mirror: a non-shallow single-commit clone with no backlog notes, which carries no history" };
  }
  return { verdict: "history", reason: "" };
}

function evaluateTopology(dir) {
  const shallow = git(dir, ["rev-parse", "--is-shallow-repository"]);
  const count = git(dir, ["rev-list", "--count", "HEAD"]);
  return classifyTopology({
    shallowStatus: shallow.status,
    shallowOut: shallow.out,
    countStatus: count.status,
    countOut: count.out,
    backlogNote: hasBacklogNote(dir),
  });
}

function grams(s) {
  const out = new Set();
  for (let i = 0; i + 4 <= s.length; i++) out.add(s.slice(i, i + 4));
  return [...out];
}

// Fragments of the token as written (break included), with the break removed, and JSON-escaped (as a break
// inside it appears in a telemetry line).
function fragmentsIn(text, row) {
  const all = new Set([...grams(row.written), ...grams(row.token), ...grams(JSON.stringify(row.written).slice(1, -1))]);
  return [...all].filter((g) => text.includes(g));
}

const SPLIT_ROWS = CLASSES.flatMap((c) => {
  const token = tokenOf(c);
  const rows = [];
  for (let k = 1; k < token.length; k++) {
    for (const [brkName, brk] of BREAKS) {
      const written = splitAt(token, k, brk);
      rows.push({ cls: c.name, prefixLen: c.prefix.length, min: c.min, k, brkName, token, written, input: `x = ${written} ;` });
    }
  }
  return rows;
});
const PREFIX_ROWS = SPLIT_ROWS.filter((r) => r.k < r.prefixLen);
const SHORT_HEAD_ROWS = SPLIT_ROWS.filter((r) => r.k >= r.prefixLen && r.k < r.prefixLen + r.min);

// Every candidate split character. Those of the line-break set are also in BREAKS; the others (space, tab,
// U+00A0) are not line breaks, and a token split by one of them must redact exactly as before (AC2).
const CANDIDATE_SPLIT_CHARS = [" ", "\t", "\v", "\f", NEL, NBSP, LS, PS];
const SEPARATORS = CANDIDATE_SPLIT_CHARS.filter((ch) => !LINE_BREAK.test(ch));
const CONTEXTS = [
  ["x = ", " ;"],
  ["x = a", " ;"],
  ["x = ", "-y ;"],
  ["x = ", "_y ;"],
  ["x = ", ".y ;"],
];
const NO_BREAK_ROWS = [
  ...CLASSES.flatMap((c) => {
    const rows = [];
    const contexts = c.noWordBefore ? CONTEXTS.filter(([pre]) => pre === "x = ") : CONTEXTS;
    for (const extra of [-1, 0, 8]) {
      for (const [pre, post] of contexts) rows.push(`${pre}${tokenOf(c, extra)}${post}`);
    }
    const token = tokenOf(c);
    for (const k of [1, c.prefix.length, c.prefix.length + 3, token.length - 2]) {
      for (const sep of SEPARATORS) rows.push(`x = ${splitAt(token, k, sep)} ;`);
    }
    return rows;
  }),
  CLASSES.map((c) => tokenOf(c)).join(" "),
  CLASSES.map((c) => tokenOf(c)).join(""),
];

const FOLLOW_STARTS = [" ", "}", '"', ";"];
const FOLLOW_ROWS = CLASSES.flatMap((c) =>
  BREAKS.flatMap(([brkName, brk]) =>
    FOLLOW_STARTS.map((start) => ({
      name: `${c.name} ${brkName} ${JSON.stringify(start)}`,
      input: `x = ${tokenOf(c)}${brk}${start}wlb-follow`,
      expected: `x = ${c.marker}${brk}${start}wlb-follow`,
    })),
  ),
);

const UUID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
// No 4-character string of any class prefix (for example proj) occurs in this path.
const HOME_FILE = "/home/someone/repo/notes/x.md";
const IDENTITY_ROWS = CLASSES.flatMap((c) => {
  const token = tokenOf(c);
  const rows = [];
  for (const k of [1, c.prefix.length + 3, c.prefix.length + c.min + 3]) {
    for (const [brkName, brk] of BREAKS) {
      const written = splitAt(token, k, brk);
      rows.push({ cls: c.name, k, brkName, token, written, input: `x = ${written} ${UUID} ${HOME_FILE}` });
      rows.push({ cls: c.name, k, brkName, token, written, input: `x = ${written} ;${brk}${UUID} ${HOME_FILE}` });
    }
  }
  return rows;
});

// AC2 never less: an unsplit token with a break of the line-break set directly before it, directly after it,
// or on both sides.
const NEVER_LESS_ROWS = CLASSES.flatMap((c) => {
  const token = tokenOf(c);
  return BREAKS.flatMap(([brkName, brk]) =>
    [
      ["before", `x =${brk}${token} ;`],
      ["after", `x = ${token}${brk}y ;`],
      ["both", `x =${brk}${token}${brk}y ;`],
    ].map(([where, input]) => ({ cls: c.name, k: where, brkName, token, written: token, input })),
  );
});

async function loadCopies() {
  const out = [];
  for (const file of COPIES) out.push([path.relative(REPO, file), await import(pathToFileURL(file).href)]);
  return out;
}

async function scrubbers() {
  const list = [];
  for (const [rel, mod] of await loadCopies()) {
    list.push([`${rel} redactString`, (s) => mod.redactString(s)]);
    list.push([`${rel} redactStringSecretsOnly`, (s) => mod.redactStringSecretsOnly(s)]);
  }
  return list;
}

// Collects every leak; each test asserts once on the result, after its loops.
function leakFailures(list, rows) {
  const failures = [];
  let checked = 0;
  for (const [name, scrub] of list) {
    for (const row of rows) {
      const out = scrub(row.input);
      const hits = typeof out === "string" ? fragmentsIn(out, row) : ["<non-string output>"];
      if (hits.length > 0) failures.push(`${name}: ${row.cls} k=${row.k} ${row.brkName}: ${JSON.stringify(hits)}`);
      checked++;
    }
  }
  return { failures, checked };
}

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function tempHomeEnv() {
  const home = tmp("wlb-home-");
  const xdg = path.join(home, ".config");
  fs.mkdirSync(xdg, { recursive: true });
  return { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg };
}

function runHook(hook, dir, envelope) {
  return spawnSync(process.execPath, [hook], {
    cwd: dir,
    input: JSON.stringify(envelope),
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: dir,
      ROUTEKIT_PROJECT_ROOT: dir,
      RKS_GUARDRAILS: "on",
      RKS_PROJECT_ID: "wlb-fixture",
      ...tempHomeEnv(),
    },
  });
}

// Every file the hook wrote under the temporary project's .rks and .routekit directories.
function writtenBytes(dir) {
  const out = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(fs.readFileSync(p, "utf8"));
    }
  };
  walk(path.join(dir, ".rks"));
  walk(path.join(dir, ".routekit"));
  return out.join("\n");
}

const ANT = CLASSES[0];
const ANT_TOKEN = tokenOf(ANT);
const HOOK_SPLITS = [2, ANT.prefix.length + 3, ANT.prefix.length + 12];
const CARRIERS = [
  {
    name: "Edit old_string",
    hook: TRACK_WRITE,
    exit: 0,
    marker: "wlb-edit-marker",
    envelope: (text) => ({ tool_name: "Edit", tool_input: { file_path: "src/plain.txt", old_string: `wlb-edit-marker ${text} ;`, new_string: "b" } }),
  },
  {
    name: "MultiEdit edits[0].new_string",
    hook: TRACK_WRITE,
    exit: 0,
    marker: "wlb-multi-marker",
    envelope: (text) => ({
      tool_name: "MultiEdit",
      tool_input: { file_path: "src/plain.txt", edits: [{ old_string: "a", new_string: `wlb-multi-marker ${text} ;` }] },
    }),
  },
  {
    name: "Bash command",
    hook: RAG_HOOK,
    exit: 2,
    marker: "wlb-bash-marker",
    envelope: (text) => ({ tool_name: "Bash", tool_input: { command: `grep wlb-bash-marker ${text} ;` }, session_id: "wlb-session" }),
  },
];

describe("redact-line-break-split-tokens / split tokens", () => {
  it("a token split at every position by each line break leaves no fragment in either tier of any copy", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, SPLIT_ROWS);
    expect(list).toHaveLength(6);
    expect(SPLIT_ROWS).toHaveLength(2640);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 2640);
  });

  it("a break inside the class prefix leaves no fragment", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, PREFIX_ROWS);
    expect(PREFIX_ROWS).toHaveLength(464);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 464);
  });

  it("a head shorter than the class minimum leaves no fragment", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, SHORT_HEAD_ROWS);
    expect(SHORT_HEAD_ROWS).toHaveLength(1472);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 1472);
  });

  it("control - the pre-change token rules leave a fragment for every prefix and short-head split", () => {
    const rows = [...PREFIX_ROWS, ...SHORT_HEAD_ROWS];
    const clean = rows.filter((r) => fragmentsIn(headRedact(r.input), r).length === 0).map((r) => `${r.cls} k=${r.k} ${r.brkName}`);
    expect(rows).toHaveLength(1936);
    expect(clean).toEqual([]);
  });
});

describe("redact-line-break-split-tokens / no line break", () => {
  it("every input without a line break redacts exactly as the pre-change token rules in both tiers of every copy", async () => {
    const list = await scrubbers();
    const withBreak = NO_BREAK_ROWS.filter((s) => LINE_BREAK.test(s));
    const maskedBefore = NO_BREAK_ROWS.filter((s) => headRedact(s) !== s).length;
    const diffs = [];
    let checked = 0;
    for (const [name, scrub] of list) {
      for (const s of NO_BREAK_ROWS) {
        const out = scrub(s);
        if (out !== headRedact(s)) diffs.push(`${name}: ${JSON.stringify(s)} -> ${JSON.stringify(out)}`);
        checked++;
      }
    }
    expect(withBreak).toEqual([]);
    expect([...SEPARATORS].sort()).toEqual([" ", "\t", NBSP].sort());
    expect(NO_BREAK_ROWS).toHaveLength(290);
    expect(maskedBefore).toBeGreaterThan(0);
    expect(diffs).toEqual([]);
    expect(checked).toBe(list.length * 290);
  });
});

describe("redact-line-break-split-tokens / following line", () => {
  it("a complete token at a line end keeps its line break and the following line unchanged", async () => {
    const list = await scrubbers();
    const diffs = [];
    let checked = 0;
    for (const [name, scrub] of list) {
      for (const row of FOLLOW_ROWS) {
        const out = scrub(row.input);
        if (out !== row.expected) diffs.push(`${name}: ${row.name}: ${JSON.stringify(out)}`);
        checked++;
      }
    }
    expect(FOLLOW_ROWS).toHaveLength(352);
    expect(diffs).toEqual([]);
    expect(checked).toBe(list.length * 352);
  });
});

describe("redact-line-break-split-tokens / identity", () => {
  it("the live tier keeps a v4 UUID and a path beside and after a split token", async () => {
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const row of IDENTITY_ROWS) {
        const out = mod.redactStringSecretsOnly(row.input);
        const name = `${rel}: ${row.cls} k=${row.k} ${row.brkName}: ${JSON.stringify(row.input)}`;
        if (!out.includes(UUID)) failures.push(`${name}: lost the UUID`);
        if (!out.includes(HOME_FILE)) failures.push(`${name}: lost the path`);
        const hits = fragmentsIn(out, row);
        if (hits.length > 0) failures.push(`${name}: keeps ${JSON.stringify(hits)}`);
        checked++;
      }
    }
    expect(IDENTITY_ROWS).toHaveLength(528);
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * 528);
  });
});

describe("redact-line-break-split-tokens / hooks on disk", () => {
  it("a split Anthropic token in an Edit, a MultiEdit and a Bash command leaves no fragment in the files the hook wrote", () => {
    const results = [];
    const baselines = [];
    for (const carrier of CARRIERS) {
      // Token-free baseline: a 4-character string the hook writes anyway is not a fragment of the token.
      const baseDir = tmp("wlb-base-");
      const base = runHook(carrier.hook, baseDir, carrier.envelope("plain baseline words"));
      const baseBytes = writtenBytes(baseDir);
      baselines.push({ name: carrier.name, ok: base.status === carrier.exit && baseBytes.includes(carrier.marker) });
      for (const k of HOOK_SPLITS) {
        const row = { token: ANT_TOKEN, written: splitAt(ANT_TOKEN, k, "\n") };
        const dir = tmp("wlb-hook-");
        const res = runHook(carrier.hook, dir, carrier.envelope(row.written));
        const bytes = writtenBytes(dir);
        results.push({
          name: `${carrier.name} k=${k}`,
          statusOk: res.status === carrier.exit,
          recorded: bytes.includes(carrier.marker),
          fragments: fragmentsIn(bytes, row).filter((g) => !baseBytes.includes(g)),
        });
      }
    }
    expect(baselines).toHaveLength(3);
    expect(baselines.filter((b) => !b.ok).map((b) => b.name)).toEqual([]);
    expect(results).toHaveLength(9);
    expect(results.filter((r) => !r.statusOk).map((r) => r.name)).toEqual([]);
    expect(results.filter((r) => !r.recorded).map((r) => r.name)).toEqual([]);
    expect(results.filter((r) => r.fragments.length > 0).map((r) => `${r.name}: ${JSON.stringify(r.fragments)}`)).toEqual([]);
  }, 240_000);
});

describe("redact-line-break-split-tokens / never less", () => {
  it("an unsplit token with a line break before it, after it or on both sides leaves no fragment", async () => {
    const list = await scrubbers();
    const unmaskedBefore = NEVER_LESS_ROWS.filter((r) => fragmentsIn(headRedact(r.input), r).length > 0).map(
      (r) => `${r.cls} ${r.k} ${r.brkName}`,
    );
    const { failures, checked } = leakFailures(list, NEVER_LESS_ROWS);
    expect(NEVER_LESS_ROWS).toHaveLength(264);
    expect(unmaskedBefore).toEqual([]);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 264);
  });
});

describe("redact-line-break-split-tokens / copies", () => {
  it("the vendored and template copies are byte-identical to the telemetry source and the vendored copy imports nothing", () => {
    const [source, vendored, seed] = COPIES.map((f) => fs.readFileSync(f, "utf8"));
    expect(source.length).toBeGreaterThan(0);
    expect(vendored).toBe(source);
    expect(seed).toBe(source);
    expect(vendored).not.toMatch(/^\s*import\s/m);
    expect(vendored).not.toMatch(/\bimport\s*\(/);
  });
});

// backlog.fix.redact-line-break-no-break-oracle-bound-to-shipped-rules
const TOPOLOGY = evaluateTopology(REPO);
const HISTORY_SKIP = TOPOLOGY.verdict === "mirror";
const requireHistory = () => expect(TOPOLOGY, TOPOLOGY.reason).toEqual({ verdict: "history", reason: "" });
let preChangeCache = null;
const preChangeSource = () => (preChangeCache ??= git(REPO, ["show", `${PRE_CHANGE_COMMIT}:packages/telemetry/src/redact.mjs`]));

// A synthetic redactor source holding the five declarations and both tiers, built from a rule list.
function syntheticSource(rules = HEAD_RULES) {
  const decls = RULE_NAMES.map((n, i) => `const ${n} = ${String(rules[i][0])};`).join("\n");
  const chain = RULE_NAMES.map((n, i) => `    .replace(${n}, ${JSON.stringify(rules[i][1])})`).join("\n");
  return [
    decls,
    "",
    "export function redactString(str, projectRoot) {",
    "  return str",
    `${chain};`,
    "}",
    "",
    "export function redactStringSecretsOnly(str) {",
    "  return str",
    `${chain};`,
    "}",
    "",
  ].join("\n");
}

const changeOneChar = (text, from, to) => {
  const out = text.replace(from, to);
  return out === text ? null : out;
};
const dropDeclaration = (text, name) => text.replace(new RegExp(`^const ${name} = .*\\n`, "m"), "");

describe("redact-line-break-split-tokens / oracle binding", () => {
  it.skipIf(HISTORY_SKIP)("the pre-change redactor is read from git history, skipped only on a positively detected published mirror", () => {
    requireHistory();
    const parent = git(REPO, ["rev-parse", `${CHANGE_COMMIT}^`]);
    const source = preChangeSource();
    expect(parent.status).toBe(0);
    expect(parent.out.trim()).toBe(PRE_CHANGE_COMMIT);
    expect(source.status).toBe(0);
    expect(source.out.length).toBeGreaterThan(0);
  });

  it("the topology gate states its verdict and reason and names the repository, not the oracle", () => {
    expect(["history", "mirror", "failure"]).toContain(TOPOLOGY.verdict);
    if (TOPOLOGY.verdict === "history") {
      expect(TOPOLOGY.reason).toBe("");
    } else {
      expect(TOPOLOGY.reason.length).toBeGreaterThan(0);
      expect(TOPOLOGY.reason).toMatch(/repository|clone/i);
      expect(TOPOLOGY.reason).not.toMatch(/HEAD_RULES|oracle/);
    }
  });

  it("the mirror classifier is pure and reads every signal in both directions", () => {
    const mirror = { shallowStatus: 0, shallowOut: "false\n", countStatus: 0, countOut: "1\n", backlogNote: false };
    const cases = [
      ["mirror", mirror, "mirror", null],
      ["shallow true", { ...mirror, shallowOut: "true\n" }, "failure", /fetch-depth/],
      ["shallow status 128", { ...mirror, shallowStatus: 128 }, "failure", /repository/],
      ["shallow status null", { ...mirror, shallowStatus: null }, "failure", /repository/],
      ["count 2", { ...mirror, countOut: "2\n" }, "history", null],
      ["count empty", { ...mirror, countOut: "" }, "failure", /repository/],
      ["count status 128", { ...mirror, countStatus: 128 }, "failure", /repository/],
      ["count status null", { ...mirror, countStatus: null }, "failure", /repository/],
      ["backlog note present", { ...mirror, backlogNote: true }, "failure", /not the published mirror/],
    ];
    const results = cases.map(([name, input, verdict, reason]) => {
      const out = classifyTopology(input);
      const again = classifyTopology(input);
      return {
        name,
        mirror: out.verdict === "mirror",
        verdict: out.verdict === verdict,
        reason: reason === null || reason.test(out.reason),
        pure: JSON.stringify(out) === JSON.stringify(again),
      };
    });
    expect(results).toHaveLength(9);
    expect(results.filter((r) => !r.verdict || !r.reason || !r.pure).map((r) => r.name)).toEqual([]);
    expect(results.filter((r) => r.mirror).map((r) => r.name)).toEqual(["mirror"]);
  });

  it("a single-commit fixture repository is classed as the mirror only while it has no backlog notes", () => {
    const dir = tmp("wlb-mirror-");
    try {
      const init = git(dir, ["-c", "init.defaultBranch=main", "init", "-q"]);
      fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
      const add = git(dir, ["add", "README.md"]);
      const commit = git(dir, ["-c", "user.name=wlb", "-c", "user.email=wlb@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture"]);
      const without = evaluateTopology(dir);
      fs.mkdirSync(path.join(dir, "notes"));
      fs.writeFileSync(path.join(dir, "notes", "backlog.x.md"), "x\n");
      const withNote = evaluateTopology(dir);
      expect([init.status, add.status, commit.status]).toEqual([0, 0, 0]);
      expect(without.verdict).toBe("mirror");
      expect(withNote.verdict).not.toBe("mirror");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(HISTORY_SKIP)("HEAD_RULES equals the pre-change file's five token rules, markers and tier order", () => {
    requireHistory();
    const source = preChangeSource();
    const { drift, checked, tiers } = ruleDrift(source.out, HEAD_RULES);
    const order = TIER_FUNCTIONS.map((fn) => {
      const names = (tiers[fn] ?? []).map(([n]) => n);
      return names.indexOf("OPENAI_SCOPED_KEY") >= 0 && names.indexOf("OPENAI_SCOPED_KEY") < names.indexOf("OPENAI_KEY");
    });
    expect(source.status).toBe(0);
    expect(RULE_NAMES.filter((n) => declaredRule(source.out, n) === null)).toEqual([]);
    expect(tiers.redactString).toHaveLength(5);
    expect(tiers.redactStringSecretsOnly).toEqual(tiers.redactString);
    expect(order).toEqual([true, true]);
    expect(drift).toEqual([]);
    expect(checked).toBe(5);
  });

  it("HEAD_RULES applies the scoped OpenAI rule before the generic sk- rule", () => {
    const scoped = HEAD_RULES.findIndex(([re]) => re.source.startsWith("sk-(?:proj|svcacct|admin)-"));
    const generic = HEAD_RULES.findIndex(([re]) => re.source.startsWith("\\bsk-[A-Za-z0-9]"));
    const swapped = HEAD_RULES.slice();
    [swapped[scoped], swapped[generic]] = [swapped[generic], swapped[scoped]];
    const input = `key ${cat("sk-", "proj-", "Q7-", "sk-", body(24))} end`;
    expect(scoped).toBeGreaterThanOrEqual(0);
    expect(generic).toBeGreaterThanOrEqual(0);
    expect(scoped).toBeLessThan(generic);
    expect(headRedact(input)).toBe("key [REDACTED-KEY] end");
    expect(reduceRules(swapped, input)).not.toBe(headRedact(input));
  });

  it("control - against a synthetic source, a one-character change to a rule, a marker or the source, or a swapped order, is reported as drift", () => {
    const source = syntheticSource();
    const base = ruleDrift(source, HEAD_RULES);
    const regexMutant = HEAD_RULES.map(([re, m], i) => (i === 0 ? [new RegExp(re.source.replace("{8,}", "{9,}"), re.flags), m] : [re, m]));
    const markerMutant = HEAD_RULES.map(([re, m], i) => (i === 1 ? [re, m.replace("TOKEN", "TOKEX")] : [re, m]));
    const swapMutant = HEAD_RULES.slice();
    [swapMutant[1], swapMutant[2]] = [swapMutant[2], swapMutant[1]];
    const sourceMutant = changeOneChar(source, "github_pat_[A-Za-z0-9_]{16,}", "github_pat_[A-Za-z0-9_]{17,}");
    const mutants = [
      ["regex", ruleDrift(source, regexMutant).drift, /ANTHROPIC_KEY/],
      ["marker", ruleDrift(source, markerMutant).drift, /TOKEX/],
      ["swap", ruleDrift(source, swapMutant).drift, /GH_TOKEN|GH_PAT/],
      ["source", sourceMutant === null ? [] : ruleDrift(sourceMutant, HEAD_RULES).drift, /GH_PAT/],
    ];
    expect(base.drift).toEqual([]);
    expect(base.checked).toBe(5);
    expect(sourceMutant).not.toBeNull();
    expect(mutants).toHaveLength(4);
    expect(mutants.filter(([, drift, named]) => drift.length === 0 || !drift.some((d) => named.test(d))).map(([n]) => n)).toEqual([]);
  });

  it("control - a synthetic source missing one of the five declarations is reported as drift", () => {
    const source = syntheticSource();
    const missing = dropDeclaration(source, "OPENAI_KEY");
    const { drift, checked } = ruleDrift(missing, HEAD_RULES);
    expect(missing).not.toBe(source);
    expect(drift.some((d) => /OPENAI_KEY: declaration missing/.test(d))).toBe(true);
    expect(checked).toBeLessThan(5);
  });

  it.skipIf(HISTORY_SKIP)("control - the pinned source with one character changed or one declaration removed is reported as drift", () => {
    requireHistory();
    const real = preChangeSource().out;
    const changed = changeOneChar(real, "/sk-ant-[A-Za-z0-9_-]{8,}/g;", "/sk-ant-[A-Za-z0-9_-]{9,}/g;");
    const removed = dropDeclaration(real, "GH_TOKEN");
    const mutants = [
      ["changed", changed === null ? [] : ruleDrift(changed, HEAD_RULES).drift, /ANTHROPIC_KEY/],
      ["removed", ruleDrift(removed, HEAD_RULES).drift, /GH_TOKEN: declaration missing/],
    ];
    expect(changed).not.toBeNull();
    expect(removed).not.toBe(real);
    expect(mutants).toHaveLength(2);
    expect(mutants.filter(([, drift, named]) => !drift.some((d) => named.test(d))).map(([n]) => n)).toEqual([]);
  });
});
