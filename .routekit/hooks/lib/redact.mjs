/**
 * Redaction core for shareable telemetry exports.
 *
 * Pure, dependency-free, standalone-importable so the deferred opt-in "share anonymous
 * usage data" uploader (notes/ideas.2026.07.05.telemetry-anon-share-mothership.md) can
 * reuse the EXACT same scrubbing before any bytes leave the machine. Over-redaction is a
 * feature here: a shared UAT/gh-issue artifact must never leak a secret, so we prefer to
 * mask a benign id than risk a live token.
 *
 * Scrubs:
 *  - Anthropic keys (sk-ant-…), OpenAI-style keys (sk-…), GitHub tokens (ghp_…, github_pat_…)
 *  - Authorization: Bearer <token> (also Bearer < token, Bearer "token") and Authorization: <any scheme> <credential>
 *  - short token-shaped Bearer values, bare auth schemes (Basic, Token, Digest, AWS4-HMAC-SHA256, ...),
 *    whole Authorization header values, and sk-proj- / sk-svcacct- / sk-admin- keys
 *  - v4 UUIDs (governor/session tokens — masked everywhere, incl. event ids)
 *  - values under secret-looking KEYS (*_API_KEY / *_SECRET / *_TOKEN / password / authorization / sessionId / _governorToken)
 *  - absolute filesystem paths (rewritten repo-relative when under projectRoot, else a <path> placeholder)
 */

// backlog.fix.redact-line-break-split-tokens: a line break (LF, CR, CRLF, VT, FF, NEL, LS or PS) at any
// position inside a prefixed token's prefix or body does not end the match, so a token split across lines
// is masked whole. A break is consumed only when a token character follows it, so a complete token at a
// line end keeps its line break. Without a line break each rule matches exactly what it matched before.
const LINE_BREAK = "(?:\\r\\n|[\\n\\r\\v\\f\\u0085\\u2028\\u2029])?";
const literalAcrossBreaks = (text) => text.split("").join(LINE_BREAK);
const bodyAcrossBreaks = (cls, min) => `(?:${LINE_BREAK}${cls}){${min},}`;
const prefixedToken = (lead, prefixes, cls, min, trail) =>
  new RegExp(
    `${lead}(?:${prefixes.map(literalAcrossBreaks).join("|")})${bodyAcrossBreaks(cls, min)}${trail}`,
    "g",
  );

const ANTHROPIC_KEY = prefixedToken("", ["sk-ant-"], "[A-Za-z0-9_-]", 8, "");
const GH_TOKEN = prefixedToken("\\b", ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], "[A-Za-z0-9]", 16, "\\b");
const GH_PAT = prefixedToken("\\b", ["github_pat_"], "[A-Za-z0-9_]", 16, "\\b");
const OPENAI_KEY = prefixedToken("\\b", ["sk-"], "[A-Za-z0-9]", 20, "\\b"); // generic sk- key (after sk-ant- handled)
// backlog.fix.hook-secret-redaction-at-source: whitespace, quotes and shell redirection operators
// (<, <<<, >) between Bearer and the value no longer hide it (Bearer < V, Bearer "V", Bearer 'V').
const BEARER = /\bBearer(?:\s|\u0085|["'<>])+[A-Za-z0-9._~+/-]{12,}=*/gi;
// An Authorization header masks the credential after ANY scheme word (Basic, Token, Digest, ...),
// keeping the header name and the scheme word visible.
const AUTHORIZATION_SCHEME = /\b(Authorization\s*[:=]\s*["']?[A-Za-z][A-Za-z0-9_-]*(?:\s|\u0085|["'<>])+)[A-Za-z0-9._~+/-][A-Za-z0-9._~+/=-]*/gi;
// backlog.fix.redact-credential-shape-rules R4: current OpenAI key formats (base64url bodies).
const OPENAI_SCOPED_KEY = prefixedToken("", ["sk-proj-", "sk-svcacct-", "sk-admin-"], "[A-Za-z0-9_-]", 20, "");
const UUID_V4 = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HOME_PATH = /(?:\/Users|\/home)\/[^/\s"']+\/[^\s"']*/g;

// Key names whose VALUE must be masked wholesale, regardless of value shape.
const SECRET_KEY = /(?:_?api[_-]?key|secret|password|passwd|authorization|bearer|access[_-]?token|refresh[_-]?token|_governortoken|session[_-]?id|sessiontoken|token)$/i;

export const REDACTED = "[REDACTED]";

// ---------------------------------------------------------------------------
// Credential shape rules (backlog.fix.redact-credential-shape-rules). A value is token-shaped, a
// credential rather than a word, when after trailing sentence punctuation is removed it holds a
// digit, any of _ ~ + / - =, an inner dot, or an uppercase letter after its first character.
// Letters-only lowercase words (tokens, usage, budget) are prose and survive.
// ---------------------------------------------------------------------------

const SHAPE_VALUE = /[A-Za-z0-9._~+/=-]+/y;
// R1: Bearer and its separators (whitespace, quotes, <, <<<, >).
const BEARER_PREFIX = /\bBearer(?:\s|\u0085|["'<>])+/gi;
// R2: bare scheme words outside a header.
const SCHEME_PREFIX = /\b(Basic|Token|ApiKey|Api-Key|Bot|OAuth|Negotiate|NTLM)([\s\u0085]+)/gi;
// R2: schemes whose credential is a comma-separated parameter list.
const PARAM_SCHEME = /\b(Digest|AWS4-HMAC-SHA256)([ \t]+)([^\r\n]*)/gi;
// R3: an Authorization header (bare, quoted as a key, or inside a quoted argument), to the end of its line.
const AUTH_HEADER = /(["']?)\b(Authorization)\b(["']?)([ \t]*[:=][ \t]*)([^\r\n]*)/gi;
const MARKERS_ONLY = /^(?:\[REDACTED[A-Z-]*\]\s*)+$/;

function isTokenShaped(value) {
  const w = String(value).replace(/[.,;:!?)\]'"]+$/, "");
  return w.length > 0 && (/[0-9_~+/=.-]/.test(w) || /^.+[A-Z]/.test(w));
}

// Mask a token-shaped value after each prefix match. Scanning resumes right after a prefix whose
// value is left alone, so a value that is itself a prefix word is still checked.
function maskShapedValues(str, prefix, label) {
  let out = "";
  let last = 0;
  let m;
  prefix.lastIndex = 0;
  while ((m = prefix.exec(str)) !== null) {
    const start = m.index + m[0].length;
    SHAPE_VALUE.lastIndex = start;
    const v = SHAPE_VALUE.exec(str);
    if (v && isTokenShaped(v[0])) {
      out += `${str.slice(last, m.index)}${label(m)}[REDACTED]${/\.*$/.exec(v[0])[0]}`;
      last = start + v[0].length;
      prefix.lastIndex = last;
    }
  }
  return out + str.slice(last);
}

// The quote character left open on this line before `offset`, or "" when none is open.
function enclosingQuote(text, offset) {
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

// Index of the first unescaped `quote` in `text`, or text.length when there is none.
function closingQuoteIndex(text, quote) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  }
  return text.length;
}

// R3: mask a header value with no floor and no shape test, keeping a scheme word visible.
function maskHeaderValue(seg) {
  const lead = /^\s*/.exec(seg)[0];
  if (lead.length === seg.length) return seg;
  const trail = /\s*$/.exec(seg)[0];
  const value = seg.slice(lead.length, seg.length - trail.length);
  const scheme = /^([A-Za-z][A-Za-z0-9_-]*)(\s+)([\s\S]+)$/.exec(value);
  if (scheme) return MARKERS_ONLY.test(scheme[3]) ? seg : `${lead}${scheme[1]}${scheme[2]}[REDACTED]${trail}`;
  return MARKERS_ONLY.test(value) ? seg : `${lead}[REDACTED]${trail}`;
}

function maskAuthorizationHeaders(str) {
  return str.replace(AUTH_HEADER, (m, q1, name, q2, sep, rest, offset, whole) => {
    const keyQuoted = q1 !== "" && q2 === q1;
    const valueQuote = rest[0] === '"' || rest[0] === "'" ? rest[0] : "";
    const body = valueQuote ? rest.slice(1) : rest;
    const quote = valueQuote || (q1 && !keyQuoted ? q1 : enclosingQuote(whole, offset));
    const end = quote ? closingQuoteIndex(body, quote) : body.length;
    return `${q1}${name}${q2}${sep}${valueQuote}${maskHeaderValue(body.slice(0, end))}${maskAuthorizationHeaders(body.slice(end))}`;
  });
}

// R2 (Digest, AWS4-HMAC-SHA256): a token-shaped first parameter masks the whole parameter list, to the
// closing quote of the enclosing string or the end of the line.
function maskParamSchemes(str) {
  return str.replace(PARAM_SCHEME, (m, scheme, sep, rest, offset, whole) => {
    const first = /^[^\s,]+/.exec(rest);
    if (!first || !isTokenShaped(first[0])) return `${scheme}${sep}${maskParamSchemes(rest)}`;
    const quote = enclosingQuote(whole, offset);
    const end = quote ? closingQuoteIndex(rest, quote) : rest.length;
    return `${scheme}${sep}[REDACTED]${maskParamSchemes(rest.slice(end))}`;
  });
}

// R1 to R3, applied in both tiers after the fixed-shape classes.
function maskCredentialShapes(str) {
  let out = maskAuthorizationHeaders(str);
  out = maskShapedValues(out, BEARER_PREFIX, () => "Bearer ");
  out = maskParamSchemes(out);
  return maskShapedValues(out, SCHEME_PREFIX, (m) => `${m[1]}${m[2]}`);
}

/**
 * Redact secret substrings from a string. Also rewrites absolute paths under `projectRoot`
 * to repo-relative form, and other home-dir absolute paths to a <path> placeholder.
 * @param {string} str
 * @param {string} [projectRoot] absolute project root, rewritten to "." when present
 */
export function redactString(str, projectRoot) {
  if (typeof str !== "string" || str.length === 0) return str;
  let out = str;
  // Project-root paths → repo-relative (do this before generic path scrubbing).
  if (projectRoot && typeof projectRoot === "string") {
    out = out.split(projectRoot).join(".");
  }
  out = out
    .replace(ANTHROPIC_KEY, "[REDACTED-ANTHROPIC-KEY]")
    .replace(GH_TOKEN, "[REDACTED-GH-TOKEN]")
    .replace(GH_PAT, "[REDACTED-GH-TOKEN]")
    .replace(BEARER, "Bearer [REDACTED]")
    .replace(AUTHORIZATION_SCHEME, "$1[REDACTED]");
  // The export tier masks every secret the live tier masks (R5), then rewrites UUIDs and paths.
  out = maskContinuedValues(
    maskCredentialShapes(out)
      .replace(OPENAI_SCOPED_KEY, "[REDACTED-KEY]")
      .replace(OPENAI_KEY, "[REDACTED-KEY]")
      .replace(NAME_VALUE_SECRET, (m, name, sep, q) => `${name}${sep}${q}[REDACTED]`),
  )
    .replace(UUID_V4, "[REDACTED-UUID]")
    .replace(HOME_PATH, "<path>");
  return out;
}

/** True when a key name indicates its value is a secret to mask wholesale. */
export function isSecretKey(key) {
  return typeof key === "string" && SECRET_KEY.test(key);
}

/**
 * Recursively redact a value (string / array / object). Secret-named keys have their value
 * masked to [REDACTED]; every string (incl. nested) is scrubbed via redactString. Numbers,
 * booleans and null pass through. Pure — returns a new value, never mutates the input.
 * @param {*} value
 * @param {object} [opts] { projectRoot }
 */
export function redactValue(value, opts = {}) {
  const { projectRoot } = opts;
  if (value == null) return value;
  if (typeof value === "string") return redactString(value, projectRoot);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, opts));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSecretKey(k) ? REDACTED : redactValue(v, opts);
    }
    return out;
  }
  return value;
}

/** Redact a single telemetry event object. Thin wrapper over redactValue for readability. */
export function redactEvent(event, opts = {}) {
  return redactValue(event, opts);
}

// ---------------------------------------------------------------------------
// Identity-preserving variant — for the LIVE LOCAL store + agent output.
//
// redactString/redactValue/redactEvent above mask UUIDs and filesystem paths too, which is
// correct for the shareable EXPORT bundle that leaves the machine but WRONG for the live
// local telemetry store: masking v4 UUIDs collapses every event's correlationId/telemetryId
// to the same string, breaking storage.read()'s correlationId filter, rks_telemetry_query,
// and cost-report.mjs bucketing. These *SecretsOnly helpers mask secret VALUES only —
// token shapes + secret-named keys + env-style NAME=value assignments — while PRESERVING
// UUIDs and paths so correlation still works. See backlog.security.agent-env-secret-leak-redaction.
// ---------------------------------------------------------------------------

// Env-style secret assignment: KEY=value / KEY: value where the KEY name looks secret.
// Masks the VALUE (keeps the name) so `GITHUB_TOKEN=abc123` → `GITHUB_TOKEN=[REDACTED]` even
// when the value is NOT itself token-shaped — the gap that let GITHUB_..._TOKEN=<plain> through.
// The name may be the bare keyword (password=..., token: ...); backlog.fix.redact-credential-shape-rules.
const NAME_VALUE_SECRET =
  /\b((?:[A-Za-z][A-Za-z0-9_]*)?(?:token|key|secret|password|passwd|credential)[A-Za-z0-9_]*)([\s\u0085]*[:=][\s\u0085]*)(["']?)[^\s\u0085"',;}]+/gi;

// ---------------------------------------------------------------------------
// Values continued on the next line (backlog.fix.redact-unprefixed-value-line-continuation). A line break is
// LF, CR, CRLF, VT, FF, NEL, LS or PS. When an unprefixed-value rule (Bearer, the bare schemes, the
// Authorization header, NAME=value) leaves a value that reaches the line end, the leading run of the next
// line in that rule's value class continues it; the chain goes on while a run itself reaches the line end.
// Line breaks are kept and each continuation run is replaced by [REDACTED].
// ---------------------------------------------------------------------------

const CONT_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/y;
const TOKEN_RUN = /[A-Za-z0-9._~+/=-]+/y;
const NAME_RUN = /[^\s\u0085"',;}]+/y;
const NAME_KEYWORD = /token|key|secret|password|passwd|credential/i;
const isNameChar = (c) => /[A-Za-z0-9_]/.test(c);
const isSepSpace = (c) => /[\s\u0085]/.test(c);

// True when the marker at `idx` is a NAME=value value: scanning back over an optional quote, the separator
// and the whole name (no length bound, so a long name cannot select the narrower token class).
function followsSecretName(str, idx) {
  let i = idx - 1;
  if (str[i] === '"' || str[i] === "'") i--;
  while (i >= 0 && isSepSpace(str[i])) i--;
  if (str[i] !== ":" && str[i] !== "=") return false;
  i--;
  while (i >= 0 && isSepSpace(str[i])) i--;
  const end = i + 1;
  while (i >= 0 && isNameChar(str[i])) i--;
  return NAME_KEYWORD.test(str.slice(i + 1, end));
}
const SHORT_HEAD_PREFIX =
  /\b(?:(Bearer)(?:\s|\u0085|["'<>])+|(?:Basic|Token|ApiKey|Api-Key|Bot|OAuth|Negotiate|NTLM|Digest|AWS4-HMAC-SHA256)[\s\u0085]+)/gi;
const MASKED_AT_LINE_END = /\[REDACTED\](\.*)(?=\r\n|[\n\r\v\f\u0085\u2028\u2029])/g;

// The continuation links after `pos`: each a line break and the non-empty run of `run` that starts the next line.
function chainAt(str, pos, run) {
  const links = [];
  let p = pos;
  for (;;) {
    CONT_BREAK.lastIndex = p;
    const b = CONT_BREAK.exec(str);
    if (!b) break;
    run.lastIndex = p + b[0].length;
    const r = run.exec(str);
    if (!r) break;
    links.push({ brk: b[0], piece: r[0] });
    p = run.lastIndex;
  }
  return { links, end: p };
}

// C2: a Bearer or bare-scheme value that reaches the line end and was not masked on its own is decided on its
// chain: masked when any piece is token-shaped, or (Bearer) when the joined pieces reach 12 characters.
function maskSplitShortHeads(str) {
  let out = "";
  let last = 0;
  let m;
  SHORT_HEAD_PREFIX.lastIndex = 0;
  while ((m = SHORT_HEAD_PREFIX.exec(str)) !== null) {
    const start = m.index + m[0].length;
    TOKEN_RUN.lastIndex = start;
    const head = TOKEN_RUN.exec(str);
    if (!head) continue;
    const { links, end } = chainAt(str, start + head[0].length, TOKEN_RUN);
    if (links.length === 0) continue;
    const pieces = [head[0], ...links.map((l) => l.piece)];
    if (pieces.some(isTokenShaped) || (m[1] && pieces.join("").length >= 12)) {
      out += `${str.slice(last, start)}${REDACTED}${links.map((l) => `${l.brk}${REDACTED}`).join("")}`;
      last = end;
      SHORT_HEAD_PREFIX.lastIndex = end;
    }
  }
  return out + str.slice(last);
}

// C1: every continuation run after a masked value that reaches the line end is masked too. The pass keys on
// the [REDACTED] marker, so a marker already in the input before a line break also masks the next line's
// leading run: more masking, never less.
function maskValueContinuations(str) {
  let out = "";
  let last = 0;
  let m;
  MASKED_AT_LINE_END.lastIndex = 0;
  while ((m = MASKED_AT_LINE_END.exec(str)) !== null) {
    const pos = m.index + m[0].length;
    const run = followsSecretName(str, m.index) ? NAME_RUN : TOKEN_RUN;
    const { links, end } = chainAt(str, pos, run);
    if (links.length === 0) continue;
    out += `${str.slice(last, pos)}${links.map((l) => `${l.brk}${REDACTED}`).join("")}`;
    last = end;
    MASKED_AT_LINE_END.lastIndex = end;
  }
  return out + str.slice(last);
}

const maskContinuedValues = (str) => maskValueContinuations(maskSplitShortHeads(str));

/**
 * Scrub secret VALUES from a string WITHOUT masking UUIDs or filesystem paths.
 * Use on the live local store + agent output, where correlationId/telemetryId (v4 UUIDs)
 * and paths must survive. Contrast redactString, which additionally masks UUIDs/paths.
 */
export function redactStringSecretsOnly(str) {
  if (typeof str !== "string" || str.length === 0) return str;
  const out = str
    .replace(ANTHROPIC_KEY, "[REDACTED-ANTHROPIC-KEY]")
    .replace(GH_TOKEN, "[REDACTED-GH-TOKEN]")
    .replace(GH_PAT, "[REDACTED-GH-TOKEN]")
    .replace(BEARER, "Bearer [REDACTED]")
    .replace(AUTHORIZATION_SCHEME, "$1[REDACTED]");
  return maskContinuedValues(
    maskCredentialShapes(out)
      .replace(OPENAI_SCOPED_KEY, "[REDACTED-KEY]")
      .replace(OPENAI_KEY, "[REDACTED-KEY]")
      .replace(NAME_VALUE_SECRET, (m, name, sep, q) => `${name}${sep}${q}[REDACTED]`),
  );
}

/**
 * Recursively scrub secret values, preserving identity/correlation fields (UUIDs) and paths.
 * Secret-NAMED keys are masked wholesale; every string is scrubbed via redactStringSecretsOnly.
 * Pure — returns a new value, never mutates.
 */
export function redactValueSecretsOnly(value) {
  if (value == null) return value;
  if (typeof value === "string") return redactStringSecretsOnly(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => redactValueSecretsOnly(v));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSecretKey(k) ? REDACTED : redactValueSecretsOnly(v);
    }
    return out;
  }
  return value;
}

/**
 * Redact secrets from a telemetry event for the LIVE local store (identity-preserving):
 * masks secret values but keeps correlationId/telemetryId so the store stays queryable.
 */
export function redactEventSecretsOnly(event) {
  return redactValueSecretsOnly(event);
}
