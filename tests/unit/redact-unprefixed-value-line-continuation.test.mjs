/**
 * backlog.fix.redact-unprefixed-value-line-continuation
 *
 * C1: when an unprefixed-value rule (Bearer, the bare auth schemes, the Authorization header, NAME=value)
 * masks a value that reaches the line end, every continuation run of its chain is masked and the line
 * breaks are kept. C2: a Bearer or bare-scheme value that reaches the line end and is not masked on its own
 * is decided on the chain. Both tiers of every source copy. Line breaks: LF, CRLF, CR, VT, FF, U+0085, U+2028
 * and U+2029. AC11 and AC12: a U+0085 between keyword and value, and an API_KEY value split by U+0085.
 *
 * Header extent (amended 2026-12-21): the Authorization header rule ends its value at CR or LF only. With VT,
 * FF, U+0085, U+2028 or U+2029 inside an Authorization header value, the break and the rest of the input stay
 * masked (AC2: never mask less), so those rows of AC3, AC5, AC8 and AC11 pin the exact pre-change output
 * instead of keeping the break and the rest of the line. Every row is still checked for fragments.
 *
 * Every value is synthetic and assembled at runtime from q z x w v j and the digits 7 and 3. Every
 * 4-character window of a value holds one of q z x w v j, and no 4 consecutive characters of the
 * surrounding test text, a redaction marker, the UUID or the path come only from that alphabet, so a
 * 4-character fragment in an output can only come from the value.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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
const fill = (alpha, n) => alpha.repeat(Math.ceil(n / alpha.length) + 1).slice(0, n);
const MIXED = cat("qzx", "7", "wvj", "3");
const LETTERS = cat("qzx", "wvj");
const VALUE16 = fill(MIXED, 16);
const VALUE_LETTER = /[qzxwvj]/;
const REST = " rest";

// The story's line-break set: LF, CRLF (one break), CR, VT, FF, NEL, LS and PS. NEL, LS and PS are built from
// code points so this source stays ASCII (a raw U+2028 or U+2029 in a regex literal is a syntax error).
const NEL = String.fromCharCode(0x85);
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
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
const LINE_BREAK_G = new RegExp("[\\n\\r\\v\\f\\u0085\\u2028\\u2029]", "g");
const breakChars = (s) => (s.match(LINE_BREAK_G) || []).join("");
const splitAt = (value, k, brk) => value.slice(0, k) + brk + value.slice(k);

// Header extent: breaks that do not end an Authorization header value, and the pre-change output of each
// Authorization lead whose value holds one of them.
const HEADER_EXTENT_BREAKS = new Set(["vt", "ff", "nel", "ls", "ps"]);
const HEADER_EXACT = new Map([
  ["authorization basic", "Authorization: Basic [REDACTED]"],
  ["authorization token", "Authorization: Token [REDACTED]"],
]);
const headerExact = (lead, brkName) => (HEADER_EXTENT_BREAKS.has(brkName) ? HEADER_EXACT.get(lead) : undefined);

function grams(s) {
  const out = new Set();
  for (let i = 0; i + 4 <= s.length; i++) out.add(s.slice(i, i + 4));
  return [...out];
}

// Fragments of the value with the breaks removed, as written (breaks included) and JSON-escaped (as a break
// inside it appears in a telemetry line). Only windows holding a value letter count.
function fragmentsIn(text, row) {
  const all = new Set([...grams(row.value), ...grams(row.written), ...grams(JSON.stringify(row.written).slice(1, -1))]);
  return [...all].filter((g) => VALUE_LETTER.test(g) && text.includes(g));
}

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

// Collects every failure; each test asserts once on the result, after its loops.
function leakFailures(list, rows) {
  const failures = [];
  let checked = 0;
  for (const [name, scrub] of list) {
    for (const row of rows) {
      const out = scrub(row.input);
      checked++;
      if (typeof out !== "string") {
        failures.push(`${name}: ${row.name}: non-string output`);
        continue;
      }
      const hits = fragmentsIn(out, row);
      if (hits.length > 0) failures.push(`${name}: ${row.name}: keeps ${JSON.stringify(hits)}`);
      if (row.keepBreaks && breakChars(out) !== breakChars(row.input)) failures.push(`${name}: ${row.name}: line breaks changed: ${JSON.stringify(out)}`);
      if (row.endsWith && !out.endsWith(row.endsWith)) failures.push(`${name}: ${row.name}: lost the end of the input: ${JSON.stringify(out)}`);
      if (row.exact !== undefined && out !== row.exact) failures.push(`${name}: ${row.name}: expected exactly ${JSON.stringify(row.exact)}, got ${JSON.stringify(out)}`);
    }
  }
  return { failures, checked };
}

// AC3: each rule, the value split at every position by each break, then the rest of the next line.
const TAIL_LEADS = [
  ["bearer", "Bearer "],
  ["authorization basic", "Authorization: Basic "],
  ["authorization token", "Authorization: Token "],
  ["token", "Token "],
  ["api key", "API_KEY="],
];
const TAIL_ROWS = TAIL_LEADS.flatMap(([lead, prefix]) => {
  const rows = [];
  for (let k = 1; k < VALUE16.length; k++) {
    for (const [brkName, brk] of BREAKS) {
      const written = splitAt(VALUE16, k, brk);
      const base = {
        name: `${lead} k=${k} ${brkName}`,
        k,
        value: VALUE16,
        written,
        tail: VALUE16.slice(k),
        input: `${prefix}${written}${REST}`,
      };
      const exact = headerExact(lead, brkName);
      rows.push(exact !== undefined ? { ...base, exact, keepBreaks: false } : { ...base, keepBreaks: true, endsWith: REST });
    }
  }
  return rows;
});

// AC4: a short lowercase Bearer head with a digit-bearing tail, and two lowercase-only pieces joining to 12+.
const SHORT_TAIL = cat("7", "wvj", "3", "qzx");
const SHORT_HEAD_ROWS = [
  ...[1, 2, 3, 4].flatMap((h) =>
    BREAKS.map(([brkName, brk]) => {
      const head = LETTERS.slice(0, h);
      return { name: `short head ${h} ${brkName}`, value: head + SHORT_TAIL, written: head + brk + SHORT_TAIL, input: `Bearer ${head}${brk}${SHORT_TAIL}${REST}` };
    }),
  ),
  ...[
    [6, 6],
    [5, 7],
    [6, 7],
  ].flatMap(([a, b]) =>
    BREAKS.map(([brkName, brk]) => {
      const first = fill(LETTERS, a);
      const second = fill(cat("vjq", "zxw"), b);
      return { name: `lowercase pieces ${a}+${b} ${brkName}`, value: first + second, written: first + brk + second, input: `Bearer ${first}${brk}${second}${REST}` };
    }),
  ),
];

// AC5: a value continued over three lines, each continuation filling its line, then a fourth line.
const CHAIN_LEADS = [
  ["bearer", "Bearer "],
  ["authorization basic", "Authorization: Basic "],
  ["api key", "API_KEY="],
];
const CHAIN_PIECES = [cat("qzx7", "wvj3"), cat("qzx", "7"), cat("wvj", "3")];
const CHAIN_ROWS = CHAIN_LEADS.flatMap(([lead, prefix]) =>
  BREAKS.map(([brkName, brk]) => {
    const written = CHAIN_PIECES.join(brk);
    const base = { name: `${lead} chain ${brkName}`, value: CHAIN_PIECES.join(""), written, input: `${prefix}${written}${brk}${REST}` };
    const exact = headerExact(lead, brkName);
    return exact !== undefined ? { ...base, exact, keepBreaks: false } : { ...base, keepBreaks: true, endsWith: REST };
  }),
);

// AC7: the nine AC3 prose sentences of backlog.fix.redact-credential-shape-rules.
const PROSE = [
  "Bearer tokens are sent in the Authorization header",
  "Send a Bearer token.",
  "the bearer scheme, then",
  "Basic usage",
  "Basic authentication is weak",
  "Token budget exceeded",
  "Digest of changes",
  "OAuth flow",
  "Bot accounts",
];

// AC8: a v4 UUID and a home-directory path after a space on the line following a masked value.
const UUID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const HOME_FILE = "/home/someone/repo/notes/a.md";
const IDENTITY_ROWS = CHAIN_LEADS.flatMap(([lead, prefix]) =>
  BREAKS.map(([brkName, brk]) => ({
    name: `${lead} ${brkName}`,
    value: VALUE16,
    written: VALUE16,
    input: `${prefix}${VALUE16}${brk}rest ${UUID} ${HOME_FILE}`,
    exact: headerExact(lead, brkName),
  })),
);

// AC2: first lines whose masked value does not reach the line end, and second lines.
const FIRST_LINES = [
  [`Bearer ${VALUE16} ;`, true],
  [`curl -H "Authorization: Basic ${VALUE16}" -s ;`, true],
  [`Token ${VALUE16} ;`, true],
  [`API_KEY=${VALUE16} ;`, true],
  ["Basic usage ;", false],
  ["plain words ;", false],
];
const RUN_LINE = `${cat("qzx7", "wvj3")}${REST} ;`;
const SECOND_LINES = [RUN_LINE, "next line", `Bearer ${VALUE16} ;`, `${UUID} ${HOME_FILE}`];

const made = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function tempHomeEnv() {
  const home = tmp("ulc-home-");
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
      RKS_PROJECT_ID: "ulc-fixture",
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

const HOOK_SPLITS = [1, 6, 15];
const CARRIERS = [
  {
    name: "Edit new_string",
    hook: TRACK_WRITE,
    exit: 0,
    marker: "ulc-edit-marker",
    envelope: (text) => ({ tool_name: "Edit", tool_input: { file_path: "src/plain.txt", old_string: "a", new_string: `ulc-edit-marker Authorization: Basic ${text}${REST}` } }),
  },
  {
    name: "Bash command",
    hook: RAG_HOOK,
    exit: 2,
    marker: "ulc-bash-marker",
    envelope: (text) => ({ tool_name: "Bash", tool_input: { command: `grep ulc-bash-marker Authorization: Basic ${text}${REST}` }, session_id: "ulc-session" }),
  },
];

describe("redact-unprefixed-value-line-continuation / continuation masked", () => {
  it("a value split at every position by each break leaves no fragment, keeps the break and ends with the rest of the line", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, TAIL_ROWS);
    // Positive control: a tail of 4 or more characters on its own line is masked by no rule.
    const controlRows = TAIL_ROWS.filter((r) => r.tail.length >= 4);
    const controlMasked = [];
    for (const [name, scrub] of list) {
      for (const r of controlRows) {
        const line = `${r.tail}${REST}`;
        if (fragmentsIn(scrub(line), { value: r.tail, written: r.tail }).length === 0) controlMasked.push(`${name}: ${r.name}`);
      }
    }
    expect(list).toHaveLength(6);
    expect(BREAKS).toHaveLength(8);
    expect(TAIL_ROWS).toHaveLength(600);
    expect(TAIL_ROWS.filter((r) => r.exact !== undefined)).toHaveLength(150);
    expect(TAIL_ROWS.filter((r) => r.keepBreaks && r.endsWith === REST)).toHaveLength(450);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 600);
    expect(controlRows).toHaveLength(480);
    expect(controlMasked).toEqual([]);
  });

  it("a short Bearer head is decided on the chain and leaves no fragment", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, SHORT_HEAD_ROWS);
    expect(SHORT_HEAD_ROWS).toHaveLength(56);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 56);
  });

  it("a value continued over three lines leaves no fragment and the fourth line survives", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, CHAIN_ROWS);
    expect(CHAIN_ROWS).toHaveLength(24);
    expect(CHAIN_ROWS.filter((r) => r.exact === "Authorization: Basic [REDACTED]")).toHaveLength(5);
    expect(CHAIN_ROWS.filter((r) => r.keepBreaks && r.endsWith === REST)).toHaveLength(19);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 24);
  });
});

// AC11: a keyword and its value separated by U+0085. AC12: an API_KEY value split at every position by U+0085.
const NEL_LEADS = [
  ["bearer", "Bearer"],
  ["authorization basic", "Authorization: Basic"],
  ["api key", "API_KEY="],
];
// The Authorization Basic row lies inside the header extent, and the scheme split needs \s, which excludes
// U+0085, so the pre-change output masks the scheme word with the value.
const NEL_SEPARATOR_ROWS = NEL_LEADS.map(([lead, prefix]) => {
  const base = { name: `${lead} nel separator`, value: VALUE16, written: VALUE16, input: `${prefix}${NEL}${VALUE16}${REST}` };
  return lead === "authorization basic" ? { ...base, exact: "Authorization: [REDACTED]" } : { ...base, endsWith: REST };
});
const NEL_SPLIT_ROWS = [];
for (let k = 1; k < VALUE16.length; k++) {
  const written = splitAt(VALUE16, k, NEL);
  NEL_SPLIT_ROWS.push({ name: `api key k=${k} nel`, value: VALUE16, written, input: `API_KEY=${written}${REST}` });
}

describe("redact-unprefixed-value-line-continuation / NEL separator", () => {
  it("a keyword and its value separated by U+0085 leave no fragment and end with the rest of the line", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, NEL_SEPARATOR_ROWS);
    // Positive control: the fragment detector finds the value in every unredacted input.
    const undetected = NEL_SEPARATOR_ROWS.filter((r) => fragmentsIn(r.input, r).length === 0).map((r) => r.name);
    expect(NEL_SEPARATOR_ROWS).toHaveLength(3);
    expect(NEL_SEPARATOR_ROWS.filter((r) => r.exact === "Authorization: [REDACTED]")).toHaveLength(1);
    expect(NEL_SEPARATOR_ROWS.filter((r) => r.endsWith === REST)).toHaveLength(2);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 3);
    expect(undetected).toEqual([]);
  });

  it("an API_KEY value split at every position by U+0085 leaves no fragment", async () => {
    const list = await scrubbers();
    const { failures, checked } = leakFailures(list, NEL_SPLIT_ROWS);
    // Positive control: the fragment detector finds the value in every unredacted input.
    const undetected = NEL_SPLIT_ROWS.filter((r) => fragmentsIn(r.input, r).length === 0).map((r) => r.name);
    expect(NEL_SPLIT_ROWS).toHaveLength(15);
    expect(failures).toEqual([]);
    expect(checked).toBe(6 * 15);
    expect(undetected).toEqual([]);
  });
});

describe("redact-unprefixed-value-line-continuation / decision pinned", () => {
  it("the first word after an Authorization header value at a line end is masked and the rest of the line survives", async () => {
    const list = await scrubbers();
    const input = `Authorization: Basic ${fill(MIXED, 12)}\nnext line`;
    const expected = "Authorization: Basic [REDACTED]\n[REDACTED] line";
    const diffs = [];
    let checked = 0;
    for (const [name, scrub] of list) {
      const out = scrub(input);
      if (out !== expected) diffs.push(`${name}: ${JSON.stringify(out)}`);
      checked++;
    }
    expect(diffs).toEqual([]);
    expect(checked).toBe(6);
  });
});

describe("redact-unprefixed-value-line-continuation / nothing else changes", () => {
  it("lines whose masked values do not reach the line end redact line by line", async () => {
    const list = await scrubbers();
    const diffs = [];
    const unmasked = [];
    const lineLocalWhenReaching = [];
    let checked = 0;
    let controls = 0;
    for (const [name, scrub] of list) {
      for (const [first, secretBearing] of FIRST_LINES) {
        if (secretBearing && scrub(first) === first) unmasked.push(`${name}: ${first}`);
        for (const second of SECOND_LINES) {
          for (const [brkName, brk] of BREAKS) {
            const whole = scrub(`${first}${brk}${second}`);
            const local = `${scrub(first)}${brk}${scrub(second)}`;
            if (whole !== local) diffs.push(`${name} ${brkName}: ${JSON.stringify(first)} / ${JSON.stringify(second)} -> ${JSON.stringify(whole)}`);
            checked++;
          }
        }
      }
      // Control: a Bearer value that does reach the line end masks the start of the next line.
      const reaching = `Bearer ${VALUE16}`;
      for (const [brkName, brk] of BREAKS) {
        if (scrub(`${reaching}${brk}${RUN_LINE}`) === `${scrub(reaching)}${brk}${scrub(RUN_LINE)}`) lineLocalWhenReaching.push(`${name} ${brkName}`);
        controls++;
      }
    }
    expect(FIRST_LINES.length * SECOND_LINES.length * BREAKS.length).toBe(192);
    expect(unmasked).toEqual([]);
    expect(diffs).toEqual([]);
    expect(checked).toBe(6 * 192);
    expect(lineLocalWhenReaching).toEqual([]);
    expect(controls).toBe(6 * 8);
  });

  it("the AC3 prose joined by each break is returned unchanged", async () => {
    const diffs = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const [brkName, brk] of BREAKS) {
        const text = PROSE.join(brk);
        for (const [tier, fn] of [
          ["redactString", (s) => mod.redactString(s)],
          ["redactStringSecretsOnly", (s) => mod.redactStringSecretsOnly(s)],
        ]) {
          const out = fn(text);
          if (out !== text) diffs.push(`${rel} ${tier} ${brkName}: ${JSON.stringify(out)}`);
          checked++;
        }
        const value = { answer: text };
        const out = mod.redactValueSecretsOnly(value);
        if (!isDeepStrictEqual(out, { answer: text })) diffs.push(`${rel} redactValueSecretsOnly ${brkName}: ${JSON.stringify(out)}`);
        checked++;
      }
    }
    expect(PROSE).toHaveLength(9);
    expect(diffs).toEqual([]);
    expect(checked).toBe(COPIES.length * BREAKS.length * 3);
  });

  it("the live tier keeps a v4 UUID and a path on the line after a masked value", async () => {
    const failures = [];
    let checked = 0;
    let exactRows = 0;
    let keepRows = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const row of IDENTITY_ROWS) {
        const out = mod.redactStringSecretsOnly(row.input);
        const name = `${rel}: ${row.name}`;
        if (row.exact !== undefined) {
          // Header extent: the UUID and the path lie inside the masked header value.
          exactRows++;
          if (out !== row.exact) failures.push(`${name}: expected exactly ${JSON.stringify(row.exact)}, got ${JSON.stringify(out)}`);
        } else {
          keepRows++;
          if (!out.includes(UUID)) failures.push(`${name}: lost the UUID: ${JSON.stringify(out)}`);
          if (!out.includes(HOME_FILE)) failures.push(`${name}: lost the path: ${JSON.stringify(out)}`);
        }
        const hits = fragmentsIn(out, row);
        if (hits.length > 0) failures.push(`${name}: keeps ${JSON.stringify(hits)}`);
        checked++;
      }
    }
    expect(IDENTITY_ROWS).toHaveLength(24);
    expect(IDENTITY_ROWS.filter((r) => r.exact === "Authorization: Basic [REDACTED]")).toHaveLength(5);
    expect(exactRows).toBe(COPIES.length * 5);
    expect(keepRows).toBe(COPIES.length * 19);
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * 24);
  });
});

describe("redact-unprefixed-value-line-continuation / hooks on disk", () => {
  it("a split Authorization value in an Edit and a Bash command leaves no fragment in the files the hook wrote", () => {
    const results = [];
    const baselines = [];
    for (const carrier of CARRIERS) {
      // Value-free baseline: the hook runs and records its marker.
      const baseDir = tmp("ulc-base-");
      const base = runHook(carrier.hook, baseDir, carrier.envelope("plain baseline words"));
      baselines.push({ name: carrier.name, ok: base.status === carrier.exit && writtenBytes(baseDir).includes(carrier.marker) });
      for (const k of HOOK_SPLITS) {
        const row = { value: VALUE16, written: splitAt(VALUE16, k, "\n") };
        const dir = tmp("ulc-hook-");
        const res = runHook(carrier.hook, dir, carrier.envelope(row.written));
        const bytes = writtenBytes(dir);
        results.push({
          name: `${carrier.name} k=${k}`,
          statusOk: res.status === carrier.exit,
          recorded: bytes.includes(carrier.marker),
          fragments: fragmentsIn(bytes, row),
        });
      }
    }
    expect(baselines).toHaveLength(2);
    expect(baselines.filter((b) => !b.ok).map((b) => b.name)).toEqual([]);
    expect(results).toHaveLength(6);
    expect(results.filter((r) => !r.statusOk).map((r) => r.name)).toEqual([]);
    expect(results.filter((r) => !r.recorded).map((r) => r.name)).toEqual([]);
    expect(results.filter((r) => r.fragments.length > 0).map((r) => `${r.name}: ${JSON.stringify(r.fragments)}`)).toEqual([]);
  }, 180_000);
});

describe("redact-unprefixed-value-line-continuation / copies", () => {
  it("the vendored and template copies are byte-identical to the telemetry source and the vendored copy imports nothing", () => {
    const [source, vendored, seed] = COPIES.map((f) => fs.readFileSync(f, "utf8"));
    expect(source.length).toBeGreaterThan(0);
    expect(vendored).toBe(source);
    expect(seed).toBe(source);
    expect(vendored).not.toMatch(/^\s*import\s/m);
    expect(vendored).not.toMatch(/\bimport\s*\(/);
  });
});
