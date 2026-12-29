/**
 * backlog.fix.planner-stderr-scrub-core-parity
 *
 * The planner's import-free stderr scrub (STDERR_SECRET_PATTERNS and scrubStderrTail in
 * packages/mcp-rks/src/llm/planner.mjs) masks at least everything the core live tier
 * redactStringSecretsOnly masks: the NAME=value keyword set (P1), prefixed tokens split by a line
 * break (P2), unprefixed values continued on the next line and NEL separators (P3), pinned by a
 * generic parity invariant over the sibling stories' rows (P4). The planner scrub is reached through
 * the exported buildLlmTimeoutObservedState, and every input is shorter than the 500-character tail cap.
 *
 * Every value is synthetic and assembled at runtime. Unprefixed values use q z x w v j and the digits
 * 7 and 3; prefixed token bodies use Q Z X W V J and 7 and 3. Every 4-character window of a value holds
 * one of those letters, and no 4 consecutive characters of a redaction marker or the surrounding test
 * text come only from that alphabet, so a 4-character fragment in an output can only come from the value.
 * The source is ASCII: NEL, LS and PS are built with String.fromCharCode.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLlmTimeoutObservedState, LLM_STDERR_TAIL_MAX_CHARS } from "../../packages/mcp-rks/src/llm/planner.mjs";
import { redactStringSecretsOnly } from "../../packages/telemetry/src/redact.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLANNER = path.join(REPO, "packages", "mcp-rks", "src", "llm", "planner.mjs");

// The static import set pinned by the AC8 test of backlog.fix.redact-credential-shape-rules.
const HEAD_PLANNER_SPECIFIERS = [
  "fs",
  "path",
  "./targets.mjs",
  "../server/plan-ready.mjs",
  "./clients.mjs",
  "./backend.mjs",
  "./claude-cli/subscription-status.mjs",
  "@routekit/telemetry",
  "../server/test-static-analysis.mjs",
  "../server/plan-quality.mjs",
];

// The no-loosening oracle: the planner scrub as it stands at @9eea4b67b, planner.mjs lines 63 to 163 (the six
// R6 constants, the eight stderr* helpers and the nine-entry list), copied verbatim from rks_exhaustive_search
// results[].text. The only change is the list binding, renamed from STDERR_SECRET_PATTERNS to HEAD_PATTERNS.
// Every word this oracle removes must still be removed by the planner.
const STDERR_SHAPE_VALUE = /[A-Za-z0-9._~+/=-]+/y;
const STDERR_BEARER_PREFIX = /\bBearer(?:\s|["'<>])+/gi;
const STDERR_SCHEME_PREFIX = /\b(Basic|Token|ApiKey|Api-Key|Bot|OAuth|Negotiate|NTLM)(\s+)/gi;
const STDERR_PARAM_SCHEME = /\b(Digest|AWS4-HMAC-SHA256)([ \t]+)([^\r\n]*)/gi;
const STDERR_AUTH_HEADER = /(["']?)\b(Authorization)\b(["']?)([ \t]*[:=][ \t]*)([^\r\n]*)/gi;
const STDERR_MARKERS_ONLY = /^(?:\[REDACTED[A-Z-]*\]\s*)+$/;

function stderrTokenShaped(value) {
  const w = String(value).replace(/[.,;:!?)\]'"]+$/, "");
  return w.length > 0 && (/[0-9_~+/=.-]/.test(w) || /^.+[A-Z]/.test(w));
}

function stderrMaskShapedValues(str, prefix, label) {
  let out = "";
  let last = 0;
  let m;
  prefix.lastIndex = 0;
  while ((m = prefix.exec(str)) !== null) {
    const start = m.index + m[0].length;
    STDERR_SHAPE_VALUE.lastIndex = start;
    const v = STDERR_SHAPE_VALUE.exec(str);
    if (v && stderrTokenShaped(v[0])) {
      out += `${str.slice(last, m.index)}${label(m)}[REDACTED]${/\.*$/.exec(v[0])[0]}`;
      last = start + v[0].length;
      prefix.lastIndex = last;
    }
  }
  return out + str.slice(last);
}

function stderrEnclosingQuote(text, offset) {
  const lineStart = Math.max(text.lastIndexOf("\n", offset - 1), text.lastIndexOf("\r", offset - 1)) + 1;
  let open = "";
  for (let i = lineStart; i < offset; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (open) open = c === open ? "" : open;
    else if (c === '"' || c === "'") open = c;
  }
  return open;
}

function stderrClosingQuoteIndex(text, quote) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  }
  return text.length;
}

function stderrMaskHeaderValue(seg) {
  const lead = /^\s*/.exec(seg)[0];
  if (lead.length === seg.length) return seg;
  const trail = /\s*$/.exec(seg)[0];
  const value = seg.slice(lead.length, seg.length - trail.length);
  const scheme = /^([A-Za-z][A-Za-z0-9_-]*)(\s+)([\s\S]+)$/.exec(value);
  if (scheme) return STDERR_MARKERS_ONLY.test(scheme[3]) ? seg : `${lead}${scheme[1]}${scheme[2]}[REDACTED]${trail}`;
  return STDERR_MARKERS_ONLY.test(value) ? seg : `${lead}[REDACTED]${trail}`;
}

function stderrMaskAuthorizationHeaders(str) {
  return str.replace(STDERR_AUTH_HEADER, (m, q1, name, q2, sep, rest, offset, whole) => {
    const keyQuoted = q1 !== "" && q2 === q1;
    const valueQuote = rest[0] === '"' || rest[0] === "'" ? rest[0] : "";
    const body = valueQuote ? rest.slice(1) : rest;
    const quote = valueQuote || (q1 && !keyQuoted ? q1 : stderrEnclosingQuote(whole, offset));
    const end = quote ? stderrClosingQuoteIndex(body, quote) : body.length;
    return `${q1}${name}${q2}${sep}${valueQuote}${stderrMaskHeaderValue(body.slice(0, end))}${stderrMaskAuthorizationHeaders(body.slice(end))}`;
  });
}

function stderrMaskParamSchemes(str) {
  return str.replace(STDERR_PARAM_SCHEME, (m, scheme, sep, rest, offset, whole) => {
    const first = /^[^\s,]+/.exec(rest);
    if (!first || !stderrTokenShaped(first[0])) return `${scheme}${sep}${stderrMaskParamSchemes(rest)}`;
    const quote = stderrEnclosingQuote(whole, offset);
    const end = quote ? stderrClosingQuoteIndex(rest, quote) : rest.length;
    return `${scheme}${sep}[REDACTED]${stderrMaskParamSchemes(rest.slice(end))}`;
  });
}

function stderrMaskCredentialShapes(str) {
  let out = stderrMaskAuthorizationHeaders(str);
  out = stderrMaskShapedValues(out, STDERR_BEARER_PREFIX, () => "Bearer ");
  out = stderrMaskParamSchemes(out);
  return stderrMaskShapedValues(out, STDERR_SCHEME_PREFIX, (m) => `${m[1]}${m[2]}`);
}

// Secret-value scrub for the stderr tail (same key shapes as the telemetry redactor; local so this
// module gains no import). An entry is [pattern, replacement] or a function over the whole text.
const HEAD_PATTERNS = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED-ANTHROPIC-KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED-GH-TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED-GH-TOKEN]"],
  [/\bBearer(?:\s|["'<>])+[A-Za-z0-9._~+/-]{12,}=*/gi, "Bearer [REDACTED]"],
  [/\b(Authorization\s*[:=]\s*["']?[A-Za-z][A-Za-z0-9_-]*(?:\s|["'<>])+)[A-Za-z0-9._~+/-][A-Za-z0-9._~+/=-]*/gi, "$1[REDACTED]"],
  stderrMaskCredentialShapes,
  [/sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g, "[REDACTED-KEY]"],
  [/\bsk-[A-Za-z0-9]{20,}\b/g, "[REDACTED-KEY]"],
  [/\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)(\s*[=:]\s*)(["']?)[^\s"']+/gi, "$1$2$3[REDACTED]"],
];
// Applies each entry as planner.mjs line 167 does: a function entry to the whole text, otherwise a replace.
const headScrub = (s) => HEAD_PATTERNS.reduce((out, entry) => (typeof entry === "function" ? entry(out) : out.replace(entry[0], entry[1])), s);

const cat = (...parts) => parts.join("");
const fill = (alpha, n) => alpha.repeat(Math.ceil(n / alpha.length) + 1).slice(0, n);
const MIXED = cat("qzx", "7", "wvj", "3");
const LETTERS = cat("qzx", "wvj");
const BODY = cat("QZX", "7", "WVJ", "3");
const VALUE16 = fill(MIXED, 16);
const VALUE_LETTER = /[qzxwvjQZXWVJ]/;
const REST = " rest";

const NEL = String.fromCharCode(0x85);
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
// The line-break set of backlog.fix.redact-line-break-split-tokens; CRLF is one break.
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
const BREAK_CHAR = new RegExp(`[\\n\\r\\v\\f${NEL}${LS}${PS}]`, "g");
const WORD_SPLIT = new RegExp(`[\\s"'=:,<>/;${NEL}]+`);
const breakChars = (s) => (s.match(BREAK_CHAR) || []).join("");
const splitAt = (value, k, brk) => value.slice(0, k) + brk + value.slice(k);

function grams(s) {
  const out = new Set();
  for (let i = 0; i + 4 <= s.length; i++) out.add(s.slice(i, i + 4));
  return [...out];
}

// Fragments of the value with the break removed and as written (break included). Only windows holding a
// value letter count.
function fragmentsIn(text, row) {
  const all = new Set([...grams(row.value), ...grams(row.written)]);
  return [...all].filter((g) => VALUE_LETTER.test(g) && text.includes(g));
}

// Words of 3 or more characters of the input that a scrubber's output no longer contains.
const removedWords = (input, output) => input.split(WORD_SPLIT).filter((w) => w.length >= 3 && !output.includes(w));

function plannerScrub(s) {
  const state = buildLlmTimeoutObservedState(
    { childSpawned: true, stdoutBytes: 0, stderrBytes: s.length, lastOutputAt: null, lastEventType: null, stderrTail: s },
    { startedAt: 0, now: () => 10 },
  );
  return state.stderrTail;
}

// Collects every planner failure; each test asserts once on the result, after its loops.
function leakFailures(rows) {
  const failures = [];
  let checked = 0;
  for (const row of rows) {
    const out = plannerScrub(row.input);
    checked++;
    if (typeof out !== "string") {
      failures.push(`${row.name}: non-string output`);
      continue;
    }
    const hits = fragmentsIn(out, row);
    if (hits.length > 0) failures.push(`${row.name}: keeps ${JSON.stringify(hits)}`);
    if (row.keepBreaks && breakChars(out) !== breakChars(row.input)) failures.push(`${row.name}: line breaks changed: ${JSON.stringify(out)}`);
    if (row.endsWith && !out.endsWith(row.endsWith)) failures.push(`${row.name}: lost the end of the input: ${JSON.stringify(out)}`);
  }
  return { failures, checked };
}

// AC2 (P1): every NAME=value keyword of the core, including the bare and boundary names of R5a of
// backlog.fix.redact-credential-shape-rules (the core changes these rows only once R5a has landed).
const P1_ROWS = [
  ["STRIPE_KEY=", ""],
  [cat("api", "key="), ""],
  ["DB_PASSWD=", ""],
  ["AWS_CREDENTIAL=", ""],
  ['client_secret: "', '"'],
  ["my_token = ", ""],
  ["key=", ""],
  ["passwd=", ""],
  ["credential: ", ""],
  [cat("x-api-", "key: "), ""],
  ["keyboard=", ""],
  ["token=", ""],
  [cat("pass", "word="), ""],
  [cat("sec", "ret: "), ""],
].map(([lead, close]) => ({ name: `name-value ${lead}`, value: VALUE16, written: VALUE16, input: `${lead}${VALUE16}${close}` }));

// AC3 (P2): [class, prefix, minimum body length]; a token of minimum length plus 8 split at every position.
const CLASSES = [
  ["anthropic", cat("sk", "-ant-"), 8],
  ["openai", cat("sk", "-"), 20],
  ["github", cat("gh", "p_"), 16],
  ["github pat", cat("github", "_pat_"), 16],
  ["openai proj", cat("sk", "-proj-"), 20],
  ["openai svcacct", cat("sk", "-svcacct-"), 20],
  ["openai admin", cat("sk", "-admin-"), 20],
];
const tokenOf = (prefix, min) => prefix + fill(BODY, min + 8);
const SPLIT_ROWS = CLASSES.flatMap(([cls, prefix, min]) => {
  const token = tokenOf(prefix, min);
  const rows = [];
  for (let k = 1; k < token.length; k++) {
    for (const [brkName, brk] of BREAKS) {
      const written = splitAt(token, k, brk);
      rows.push({ name: `${cls} k=${k} ${brkName}`, k, prefixLength: prefix.length, min, value: token, written, input: `x = ${written} ;` });
    }
  }
  return rows;
});
const inPrefix = (r) => r.k < r.prefixLength;
const shortHead = (r) => r.k >= r.prefixLength && r.k - r.prefixLength < r.min;

// AC4 (P3 C1): each rule, the value split at every position by each break, then the rest of the next line.
const TAIL_LEADS = [
  ["bearer", "Bearer "],
  ["authorization basic", "Authorization: Basic "],
  ["authorization token", "Authorization: Token "],
  ["token", "Token "],
  ["api key", "API_KEY="],
];
// The Authorization header value runs to CR or LF only (planner STDERR_AUTH_HEADER, core AUTH_HEADER), so with
// VT, FF, NEL, LS or PS inside the value the break and the rest of the input stay masked, today and in the core.
// Those 150 rows are checked for no fragment only (the set of the core test's HEADER_EXTENT_BREAKS).
const HEADER_EXTENT_LEADS = new Set(["authorization basic", "authorization token"]);
const HEADER_EXTENT_BREAKS = new Set(["vt", "ff", "nel", "ls", "ps"]);
const inHeaderExtent = (lead, brkName) => HEADER_EXTENT_LEADS.has(lead) && HEADER_EXTENT_BREAKS.has(brkName);
const TAIL_ROWS = TAIL_LEADS.flatMap(([lead, prefix]) => {
  const rows = [];
  for (let k = 1; k < VALUE16.length; k++) {
    for (const [brkName, brk] of BREAKS) {
      const written = splitAt(VALUE16, k, brk);
      const base = { name: `${lead} k=${k} ${brkName}`, value: VALUE16, written, input: `${prefix}${written}${REST}` };
      rows.push(inHeaderExtent(lead, brkName) ? base : { ...base, keepBreaks: true, endsWith: REST });
    }
  }
  return rows;
});

// AC5 (P3 C2): a short lowercase Bearer head with a digit-bearing tail, and two lowercase pieces joining to 12+.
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

// AC5 of backlog.fix.redact-unprefixed-value-line-continuation: a value continued over three lines.
const CHAIN_PIECES = [cat("qzx7", "wvj3"), cat("qzx", "7"), cat("wvj", "3")];
const CHAIN_ROWS = [
  ["bearer", "Bearer "],
  ["authorization basic", "Authorization: Basic "],
  ["api key", "API_KEY="],
].flatMap(([lead, prefix]) =>
  BREAKS.map(([brkName, brk]) => {
    const written = CHAIN_PIECES.join(brk);
    return { name: `${lead} chain ${brkName}`, value: CHAIN_PIECES.join(""), written, input: `${prefix}${written}${brk}${REST}` };
  }),
);

// AC9 (P3 separator): a NEL between the keyword and the value.
// Then the eight bare scheme words of planner STDERR_SCHEME_PREFIX and core SCHEME_PREFIX, with no trailing space.
// The Authorization: Basic row lies inside the header extent and is checked for no fragment only.
const SCHEME_WORDS = ["Basic", "Token", "ApiKey", "Api-Key", "Bot", "OAuth", "Negotiate", "NTLM"];
const NEL_KEYWORD_ROWS = [
  ["bearer", "Bearer"],
  ["authorization basic", "Authorization: Basic"],
  ["api key", "API_KEY="],
  ...SCHEME_WORDS.map((word) => [`scheme ${word}`, word]),
].map(([lead, prefix]) => {
  const base = { name: `${lead} nel`, value: VALUE16, written: VALUE16, input: `${prefix}${NEL}${VALUE16}${REST}` };
  return lead === "authorization basic" ? base : { ...base, endsWith: REST };
});

// AC10: an API_KEY value split by a NEL at every position.
const NEL_SPLIT_ROWS = Array.from({ length: VALUE16.length - 1 }, (_, i) => {
  const written = splitAt(VALUE16, i + 1, NEL);
  return { name: `api key nel k=${i + 1}`, value: VALUE16, written, input: `API_KEY=${written}${REST}` };
});

// The AC2, AC4, AC5 and AC6 rows of backlog.fix.redact-credential-shape-rules.
const b64 = (s) => Buffer.from(s).toString("base64");
const SHORT = {
  digit6: cat("qz", "7", "xwv"),
  dashUnderscore8: cat("qz-x", "w_vj"),
  upper4: cat("qZ", "xW"),
  innerDot: cat("qzx", ".", "wvj"),
  pad5: cat("qzxw", "="),
};
const bearerForms = (v) => [`Bearer ${v}`, `Bearer <${v}`, `Bearer < ${v}`, `Bearer "${v}"`, `Bearer '${v}'`];
const SCHEME_V = cat("qz", "7", "xw");
const HEX = cat("9f3a", "c0de".repeat(7));
const SIG = cat("ab12", "ef34".repeat(15));
const CRED = cat("QZ", "SYNTH", "0".repeat(10));
const BODY40 = cat("Ab3-", "x_9Q").repeat(5);
const SHAPE_INPUTS = [
  ...Object.values(SHORT).flatMap(bearerForms),
  `Basic ${b64(cat("u", ":", "p"))}`,
  `Basic ${b64(cat("u", ":", "pw"))}`,
  `Token ${cat("qz", "7")}`,
  `ApiKey ${SCHEME_V}`,
  `Api-Key ${SCHEME_V}`,
  `Bot ${SCHEME_V}`,
  cat('Digest username="u", realm="r", response="', HEX, '"'),
  cat("AWS4-HMAC-SHA256 Credential=", CRED, "/20261219/us-east-1/s3/aws4_request, Signature=", SIG),
  `Authorization: Custom ${cat("qzx", "wvj")}`,
  `authorization=${cat("qz", "x")}`,
  `"authorization": "Basic ${b64(cat("u", ":", "p"))}"`,
  `-H "Authorization: Token ${cat("qz", "7")}"`,
  ...CLASSES.slice(4).map(([, prefix]) => `key ${prefix}${BODY40}`),
];

// AC6 (P4): the parity corpus.
const CORPUS = [...P1_ROWS, ...SPLIT_ROWS, ...TAIL_ROWS, ...SHORT_HEAD_ROWS, ...CHAIN_ROWS, ...NEL_KEYWORD_ROWS, ...NEL_SPLIT_ROWS]
  .map((r) => r.input)
  .concat(SHAPE_INPUTS);

// AC1: inputs the HEAD list masks, beside the corpus.
const HEAD_ONLY_INPUTS = [
  ...CLASSES.slice(0, 4).map(([, prefix, min]) => `x = ${tokenOf(prefix, min)} ;`),
  `Bearer ${VALUE16}`,
  `GITHUB_TOKEN=${VALUE16}`,
  `${cat("pass", "word")}="${VALUE16}"`,
  `SECRET: ${VALUE16}`,
  `${"x".repeat(40)} key ${tokenOf(cat("sk", "-ant-"), 8)}`,
];

// AC7: the nine AC3 prose sentences of backlog.fix.redact-credential-shape-rules, and a secret-free input.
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
const PLAIN_INPUT = "cat notes/b.md and echo done";
const FALSE_POSITIVE_INPUTS = [...PROSE, ...BREAKS.map(([, brk]) => PROSE.join(brk)), PLAIN_INPUT];

describe("planner-stderr-scrub-core-parity / harness", () => {
  it("every planner input is shorter than the 500-character tail cap", () => {
    const inputs = [...CORPUS, ...HEAD_ONLY_INPUTS, ...FALSE_POSITIVE_INPUTS];
    const tooLong = inputs.filter((s) => s.length >= LLM_STDERR_TAIL_MAX_CHARS).map((s) => s.length);
    expect(LLM_STDERR_TAIL_MAX_CHARS).toBe(500);
    expect(inputs).toHaveLength(2536 + 9 + 18);
    expect(tooLong).toEqual([]);
  });
});

describe("planner-stderr-scrub-core-parity / no loosening", () => {
  it("every word the HEAD planner patterns removed is still removed by the planner", () => {
    const rows = [...CORPUS, ...HEAD_ONLY_INPUTS];
    const kept = [];
    let compared = 0;
    for (const input of rows) {
      const out = plannerScrub(input);
      for (const w of removedWords(input, headScrub(input))) if (out.includes(w)) kept.push(`${JSON.stringify(input)}: keeps ${w}`);
      compared++;
    }
    // Positive control: the HEAD oracle changes every HEAD-only row.
    const headUnchanged = HEAD_ONLY_INPUTS.filter((s) => headScrub(s) === s);
    expect(HEAD_ONLY_INPUTS).toHaveLength(9);
    expect(headUnchanged).toEqual([]);
    expect(kept).toEqual([]);
    expect(compared).toBe(2536 + 9);
  });
});

describe("planner-stderr-scrub-core-parity / NAME=value keywords", () => {
  it("the planner leaves no fragment of a value after every core NAME=value keyword", () => {
    const { failures, checked } = leakFailures(P1_ROWS);
    const coreUnchanged = P1_ROWS.filter((r) => redactStringSecretsOnly(r.input) === r.input).map((r) => r.name);
    expect(P1_ROWS).toHaveLength(14);
    expect(coreUnchanged).toEqual([]);
    expect(failures).toEqual([]);
    expect(checked).toBe(14);
  });
});

describe("planner-stderr-scrub-core-parity / split prefixed tokens", () => {
  it("a token of each class split at every position by each break leaves no fragment", () => {
    const { failures, checked } = leakFailures(SPLIT_ROWS);
    expect(SPLIT_ROWS).toHaveLength(1776);
    expect(SPLIT_ROWS.filter(inPrefix)).toHaveLength(368);
    expect(SPLIT_ROWS.filter(shortHead)).toHaveLength(960);
    expect(failures).toEqual([]);
    expect(checked).toBe(1776);
  });
});

describe("planner-stderr-scrub-core-parity / unprefixed continuation", () => {
  it("a value split at every position by each break leaves no fragment and keeps the break and the rest of the line", () => {
    const { failures, checked } = leakFailures(TAIL_ROWS);
    expect(TAIL_ROWS).toHaveLength(600);
    expect(TAIL_ROWS.filter((r) => r.endsWith === REST && r.keepBreaks === true)).toHaveLength(450);
    expect(TAIL_ROWS.filter((r) => r.endsWith === undefined && r.keepBreaks === undefined)).toHaveLength(150);
    expect(failures).toEqual([]);
    expect(checked).toBe(600);
  });

  it("a short Bearer head or two lowercase pieces split by each break leave no fragment", () => {
    const { failures, checked } = leakFailures(SHORT_HEAD_ROWS);
    expect(SHORT_HEAD_ROWS).toHaveLength(56);
    expect(failures).toEqual([]);
    expect(checked).toBe(56);
  });
});

describe("planner-stderr-scrub-core-parity / NEL separator", () => {
  it("a NEL between keyword and value leaves no fragment and keeps the rest of the line", () => {
    const { failures, checked } = leakFailures(NEL_KEYWORD_ROWS);
    expect(NEL_KEYWORD_ROWS).toHaveLength(11);
    expect(NEL_KEYWORD_ROWS.filter((r) => r.endsWith === REST)).toHaveLength(10);
    expect(failures).toEqual([]);
    expect(checked).toBe(11);
  });

  it("an API_KEY value split by a NEL at every position leaves no fragment", () => {
    const { failures, checked } = leakFailures(NEL_SPLIT_ROWS);
    expect(NEL_SPLIT_ROWS).toHaveLength(15);
    expect(failures).toEqual([]);
    expect(checked).toBe(15);
  });
});

describe("planner-stderr-scrub-core-parity / parity with the core", () => {
  it("every word the core live tier removed is absent from the planner output", () => {
    const coreUnchanged = [];
    const nothingRemoved = [];
    const kept = [];
    let compared = 0;
    for (const input of CORPUS) {
      const core = redactStringSecretsOnly(input);
      if (core === input) coreUnchanged.push(JSON.stringify(input)); // positive control
      const removed = removedWords(input, core);
      if (removed.length === 0) nothingRemoved.push(JSON.stringify(input));
      const out = plannerScrub(input);
      for (const w of removed) if (out.includes(w)) kept.push(`${JSON.stringify(input)}: keeps ${w}`);
      compared++;
    }
    expect(CORPUS).toHaveLength(2536);
    expect(coreUnchanged).toEqual([]);
    expect(nothingRemoved).toEqual([]);
    expect(kept).toEqual([]);
    expect(compared).toBe(2536);
  });
});

describe("planner-stderr-scrub-core-parity / no new false positives", () => {
  it("the AC3 prose singly and joined by each break and a secret-free input are returned unchanged", () => {
    const changed = [];
    let checked = 0;
    for (const s of FALSE_POSITIVE_INPUTS) {
      const out = plannerScrub(s);
      if (out !== s) changed.push(`${JSON.stringify(s)} -> ${JSON.stringify(out)}`);
      checked++;
    }
    expect(FALSE_POSITIVE_INPUTS).toHaveLength(18);
    expect(changed).toEqual([]);
    expect(checked).toBe(18);
  });
});

describe("planner-stderr-scrub-core-parity / imports", () => {
  it("planner.mjs keeps its pinned static imports and imports no redact module and still declares STDERR_SECRET_PATTERNS", () => {
    const src = fs.readFileSync(PLANNER, "utf8");
    const specs = [...src.matchAll(/^import\s[^;]*?\sfrom\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0); // positive control: the import scan found the header
    expect(specs.filter((s) => !HEAD_PLANNER_SPECIFIERS.includes(s))).toEqual([]);
    expect(specs.filter((s) => s.includes("redact"))).toEqual([]);
    expect(src).not.toMatch(/\bimport\s*\(\s*["'][^"']*redact/);
    expect(src).toContain("const STDERR_SECRET_PATTERNS = [");
  });
});
