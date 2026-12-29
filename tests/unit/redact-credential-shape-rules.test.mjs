/**
 * backlog.fix.redact-credential-shape-rules
 *
 * Shape rules for the redaction core: short token-shaped Bearer values (R1), bare auth schemes (R2),
 * Authorization header context (R3), current OpenAI key formats (R4), the export tier as a superset
 * of the live tier (R5), and the planner's import-free stderr scrub list (R6). R5a: bare keyword NAME=value
 * names are masked. R7: the write-telemetry boundary fixture keeps its cut-prefix control meaningful.
 *
 * Every credential value is synthetic and assembled at runtime. No token-shaped literal is committed.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildLlmTimeoutObservedState } from "../../packages/mcp-rks/src/llm/planner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..", "..");
const COPIES = [
  path.join(REPO, "packages", "telemetry", "src", "redact.mjs"),
  path.join(REPO, "packages", "hooks", "lib", "redact.mjs"),
  path.join(REPO, "templates", "generic", ".routekit", "hooks", "lib", "redact.mjs"),
];
const PLANNER = path.join(REPO, "packages", "mcp-rks", "src", "llm", "planner.mjs");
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

const cat = (...parts) => parts.join("");
const b64 = (s) => Buffer.from(s).toString("base64");
const core = (v) => v.replace(/=+$/, "");

// R1: short, token-shaped Bearer values.
const SHORT = {
  digit6: cat("qz", "7", "xwv"),
  dashUnderscore8: cat("qz-x", "w_vy"),
  upper4: cat("qZ", "xW"),
  innerDot: cat("qzx", ".", "wvy"),
  pad5: cat("qzxw", "="),
};
const bearerForms = (v) => [`Bearer ${v}`, `Bearer <${v}`, `Bearer < ${v}`, `Bearer "${v}"`, `Bearer '${v}'`];
const WORD12 = cat("qzxwvu", "tsrpon");
const V12 = cat("SYNTH", "bearer", "0123456789ab");

// R2: bare schemes.
const BASIC_SHORT = b64(cat("u", ":", "p"));
const BASIC_PAD = b64(cat("u", ":", "pw"));
const SCHEME_V = cat("qz", "8", "xw");
const TOKEN_V = cat("qz", "9");
const HEX = cat("9f3a", "c0de".repeat(7));
const SIG = cat("ab12", "ef34".repeat(15));
const CRED = cat("QZ", "SYNTH", "0".repeat(10));
const DIGEST = cat('Digest username="u", realm="r", response="', HEX, '"');
const AWS4 = cat("AWS4-HMAC-SHA256 Credential=", CRED, "/20261219/us-east-1/s3/aws4_request, Signature=", SIG);

// R4: current OpenAI key formats.
const BODY40 = cat("Ab3-", "x_9Q").repeat(5);
const OPENAI_PREFIXES = ["sk-proj-", "sk-svcacct-", "sk-admin-"];

// Existing classes, for the category-label rows.
const GHP = cat("ghp", "_", "SYNTHETIC", "0".repeat(27));
const SKANT = cat("sk", "-ant-", "SYNTHETIC", "test0001");
const API = cat("synthetic-apikey-", "value-0001");

const UUID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";

// Rows are [input, fragments that must not survive].
const R1_ROWS = Object.values(SHORT).flatMap((v) => bearerForms(v).map((input) => [input, [core(v)]]));
const R2_ROWS = [
  [`Basic ${BASIC_SHORT}`, [BASIC_SHORT]],
  [`Basic ${BASIC_PAD}`, [core(BASIC_PAD)]],
  [`Token ${TOKEN_V}`, [TOKEN_V]],
  [`ApiKey ${SCHEME_V}`, [SCHEME_V]],
  [`Api-Key ${SCHEME_V}`, [SCHEME_V]],
  [`Bot ${SCHEME_V}`, [SCHEME_V]],
];
const LIST_ROWS = [
  [DIGEST, [HEX, 'username="u"', 'realm="r"']],
  [AWS4, [CRED, SIG]],
];
// [input, fragments, scheme text that stays visible or null]
const R3_ROWS = [
  [`Authorization: Custom ${cat("qzx", "wvu")}`, [cat("qzx", "wvu")], "Authorization: Custom"],
  [`authorization=${cat("qz", "x")}`, [cat("qz", "x")], null],
  [`"authorization": "Basic ${BASIC_SHORT}"`, [BASIC_SHORT], "Basic"],
  [`-H "Authorization: Token ${cat("qz", "1")}"`, [cat("qz", "1")], "Authorization: Token"],
];
const R3_MASK_ROWS = R3_ROWS.map(([input, frags]) => [input, frags]);
const R4_ROWS = OPENAI_PREFIXES.map((p) => [`key ${p}${BODY40}`, [BODY40]]);
const NAME_VALUE_ROWS = [
  [`GITHUB_TOKEN=${cat("plain", "value")}`, [cat("plain", "value")]],
  [`API_KEY: "${cat("pl", "ain")}"`, [cat("pl", "ain")]],
  [`password=${cat("hun", "ter")}`, [cat("hun", "ter")]],
];
const SUPERSET_ROWS = [...R1_ROWS, ...R2_ROWS, ...LIST_ROWS, ...R3_MASK_ROWS, ...R4_ROWS, ...NAME_VALUE_ROWS];

// R5a: bare keyword names (every scrubber, the planner included).
const BARE_NAME_ROWS = [
  [`password=${cat("hun", "ter")}`, [cat("hun", "ter")]],
  [`token: ${cat("ab", "c1")}`, [cat("ab", "c1")]],
  [`secret=${cat("plain", "value")}`, [cat("plain", "value")]],
];
// R5a in the three copies: a bare key name, then the NAME=value rows asserted masked at HEAD
// (tests/unit/telemetry-redact.test.mjs and tests/unit/hook-output-constant-line-exemption.test.mjs).
const COPY_NAME_ROWS = [
  [`key=${cat("plain", "key9")}`, [cat("plain", "key9")]],
  [`GITHUB_TOKEN=${cat("plainNotA", "Token123")}`, [cat("plainNotA", "Token123")]],
  [`apiKey: ${cat("mysecret", "value")}`, [cat("mysecret", "value")]],
  [`DB_PASSWORD=${cat("hun", "ter2")}`, [cat("hun", "ter2")]],
  ["RKS_SUBSCRIPTION_CREDENTIAL=1", ["=1"]],
];

// R7: the write-telemetry boundary fixture, 12 lowercase letters then the same 12 in uppercase.
const FIXTURE_HEAD = cat("qzxwvt", "srpnml");
const FIXTURE = FIXTURE_HEAD + FIXTURE_HEAD.toUpperCase();
const WITNESS = path.join(REPO, "tests", "unit", "write-telemetry-preview-redact-before-truncate.test.mjs");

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
const PLAIN = [
  "notes/x.md",
  "packages/hooks/lib/redact.mjs",
  "src/token/index.mjs",
  "docs/basic-usage.md",
  "cat notes/b.md ; echo done",
  "/home/someone/project/notes/x.md",
  `correlationId=${UUID}`,
];

const LABEL_ROWS = [
  `grep foo Bearer ${V12} API_KEY=${API} ${GHP} ${SKANT}`,
  `grep foo Bearer ${SHORT.digit6} ${GHP} ${SKANT}`,
  `grep foo Token ${TOKEN_V} ${GHP} ${SKANT}`,
  `curl -H "Authorization: Basic ${BASIC_SHORT}" ${GHP} ${SKANT}`,
  `key sk-proj-${BODY40} ${GHP} ${SKANT}`,
  `${GHP} ${SKANT} ${DIGEST}`,
  `${GHP} ${SKANT} ${AWS4}`,
];

function plannerScrub(s) {
  const state = buildLlmTimeoutObservedState(
    { childSpawned: true, stdoutBytes: 0, stderrBytes: s.length, lastOutputAt: null, lastEventType: null, stderrTail: s },
    { startedAt: 0, now: () => 10 },
  );
  return state.stderrTail;
}

async function loadCopies() {
  const out = [];
  for (const file of COPIES) out.push([path.relative(REPO, file), await import(pathToFileURL(file).href)]);
  return out;
}

// Both tiers of every source copy, plus the planner's stderr scrub.
async function scrubbers() {
  const list = [];
  for (const [rel, mod] of await loadCopies()) {
    list.push([`${rel} redactString`, (s) => mod.redactString(s)]);
    list.push([`${rel} redactStringSecretsOnly`, (s) => mod.redactStringSecretsOnly(s)]);
  }
  list.push(["planner stderr scrub", plannerScrub]);
  return list;
}

// Collects every masking failure; each test asserts once on the result, after its loops.
function maskFailures(list, rows) {
  const failures = [];
  let checked = 0;
  for (const [name, scrub] of list) {
    for (const [input, frags] of rows) {
      const out = scrub(input);
      if (typeof out !== "string" || out.length === 0) {
        failures.push(`${name}: ${input}: empty or non-string output`);
      } else {
        for (const f of frags) if (out.includes(f)) failures.push(`${name}: ${input}: keeps ${f}`);
      }
      checked++;
    }
  }
  return { failures, checked };
}

const tiers = (mod) => [
  ["redactStringSecretsOnly", (s) => mod.redactStringSecretsOnly(s)],
  ["redactString", (s) => mod.redactString(s)],
];

describe("redact-credential-shape-rules / no loosening", () => {
  it("a 12-letter lowercase word after Bearer stays masked in both tiers of every copy and the planner", async () => {
    const list = await scrubbers();
    expect(list.length).toBe(7);
    const rows = [[`Bearer ${WORD12}`, [WORD12]], [`Bearer ${V12}`, [V12]]];
    const { failures, checked } = maskFailures(list, rows);
    const unlabeled = [];
    for (const [name, scrub] of list) {
      if (!scrub(`Bearer ${WORD12}`).includes("Bearer [REDACTED]")) unlabeled.push(name);
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(list.length * rows.length);
    expect(unlabeled).toEqual([]);
  });

  it("a quoted Authorization header value ends at its closing quote and the text after it survives", async () => {
    const input = `curl -H "Authorization: Bearer ${V12}" https://example.invalid/api`;
    const expected = 'curl -H "Authorization: Bearer [REDACTED]" https://example.invalid/api';
    const single = `curl -H 'Authorization: Basic ${BASIC_SHORT}' next-arg`;
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const [tier, fn] of tiers(mod)) {
        const name = `${rel} ${tier}`;
        const quoted = fn(input);
        if (quoted !== expected) failures.push(`${name}: double-quoted header gave ${quoted}`);
        const out = fn(single);
        if (!out.includes("Authorization: Basic [REDACTED]")) failures.push(`${name}: single-quoted header lost Authorization: Basic [REDACTED]`);
        if (out.includes(BASIC_SHORT)) failures.push(`${name}: single-quoted header keeps the value`);
        if (!out.endsWith("' next-arg")) failures.push(`${name}: text after the closing quote changed: ${out}`);
        checked++;
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * 2);
    const planned = plannerScrub(input);
    expect(planned).not.toContain(V12);
    expect(planned).toContain("https://example.invalid/api");
  });
});

describe("redact-credential-shape-rules / short token-shaped Bearer values", () => {
  it("every short token-shaped Bearer value is masked after each separator in both tiers and the planner", async () => {
    expect(R1_ROWS.length).toBe(25);
    const list = await scrubbers();
    const { failures, checked } = maskFailures(list, R1_ROWS);
    expect(failures).toEqual([]);
    expect(checked).toBe(list.length * R1_ROWS.length);
  });
});

describe("redact-credential-shape-rules / prose and paths survive", () => {
  it("the AC3 prose is returned unchanged by both tiers of every copy and the planner", async () => {
    const list = await scrubbers();
    const changed = [];
    let checked = 0;
    for (const [name, scrub] of list) {
      for (const s of PROSE) {
        const out = scrub(s);
        if (out !== s) changed.push(`${name}: ${s} -> ${out}`);
        checked++;
      }
    }
    expect(changed).toEqual([]);
    expect(checked).toBe(list.length * PROSE.length);
  });

  it("ordinary paths, a v4 UUID and a plain command are returned unchanged by the live tier and the planner", async () => {
    const changed = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const s of PLAIN) {
        const out = mod.redactStringSecretsOnly(s);
        if (out !== s) changed.push(`${rel} redactStringSecretsOnly: ${s} -> ${out}`);
        checked++;
      }
      // The export tier still rewrites home paths and UUIDs; the relative paths and the command are unchanged.
      for (const s of PLAIN.slice(0, 5)) {
        const out = mod.redactString(s);
        if (out !== s) changed.push(`${rel} redactString: ${s} -> ${out}`);
        checked++;
      }
    }
    for (const s of PLAIN) {
      const out = plannerScrub(s);
      if (out !== s) changed.push(`planner: ${s} -> ${out}`);
      checked++;
    }
    expect(changed).toEqual([]);
    expect(checked).toBe(COPIES.length * (PLAIN.length + 5) + PLAIN.length);
  });
});

describe("redact-credential-shape-rules / bare auth schemes", () => {
  it("a token-shaped value after each bare scheme word is masked in both tiers and the planner", async () => {
    const list = await scrubbers();
    const { failures, checked } = maskFailures(list, R2_ROWS);
    expect(failures).toEqual([]);
    expect(checked).toBe(list.length * R2_ROWS.length);
  });

  it("a token-shaped first Digest or AWS4-HMAC-SHA256 parameter masks the whole parameter list", async () => {
    const list = await scrubbers();
    const { failures, checked } = maskFailures(list, LIST_ROWS);
    expect(failures).toEqual([]);
    expect(checked).toBe(list.length * LIST_ROWS.length);
  });
});

describe("redact-credential-shape-rules / Authorization header context", () => {
  it("an Authorization header value is masked with no floor and no shape test and the scheme word stays visible", async () => {
    const list = await scrubbers();
    const { failures, checked } = maskFailures(list, R3_MASK_ROWS);
    const hidden = [];
    let visibleChecked = 0;
    for (const [name, scrub] of list) {
      for (const [input, , visible] of R3_ROWS) {
        if (!visible) continue;
        if (!scrub(input).includes(visible)) hidden.push(`${name}: ${input} lost ${visible}`);
        visibleChecked++;
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(list.length * R3_MASK_ROWS.length);
    expect(hidden).toEqual([]);
    expect(visibleChecked).toBe(list.length * R3_ROWS.filter((r) => r[2]).length);
  });

  it("an unquoted Authorization header is masked to the end of its line and the next line after its first word survives", async () => {
    const tail = cat("qz", "tail", "7");
    const input = `Authorization: Basic ${BASIC_SHORT} ${tail}\nnext line`;
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const [tier, fn] of tiers(mod)) {
        const name = `${rel} ${tier}`;
        const out = fn(input);
        if (out.includes(BASIC_SHORT)) failures.push(`${name}: keeps the header value`);
        if (out.includes(tail)) failures.push(`${name}: keeps the second word`);
        if (!out.includes("Authorization: Basic")) failures.push(`${name}: lost Authorization: Basic`);
        // Exactly one line break, kept. The following line after its first word is unchanged; its first
        // word may be masked by backlog.fix.redact-unprefixed-value-line-continuation (C1).
        if (out.split("\n").length !== 2) failures.push(`${name}: line count changed: ${JSON.stringify(out)}`);
        if (!(out.endsWith("\nnext line") || out.endsWith("\n[REDACTED] line"))) failures.push(`${name}: following line changed: ${JSON.stringify(out)}`);
        checked++;
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * 2);
  });
});

describe("redact-credential-shape-rules / current OpenAI key formats", () => {
  it("sk-proj-, sk-svcacct- and sk-admin- keys are masked as the KEY label in both tiers and the planner", async () => {
    const list = await scrubbers();
    const { failures, checked } = maskFailures(list, R4_ROWS);
    const unlabeled = [];
    for (const [name, scrub] of list) {
      for (const [input] of R4_ROWS) {
        if (!scrub(input).includes("[REDACTED-KEY]")) unlabeled.push(`${name}: ${input}`);
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(list.length * R4_ROWS.length);
    expect(unlabeled).toEqual([]);
  });

  it("the live tier keeps a v4 UUID and a filesystem path beside a masked sk-proj- key", async () => {
    const p = "/home/someone/project/notes/x.md";
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      const out = mod.redactStringSecretsOnly(`${UUID} ${p} sk-proj-${BODY40}`);
      if (!out.includes(UUID)) failures.push(`${rel}: lost the UUID`);
      if (!out.includes(p)) failures.push(`${rel}: lost the path`);
      if (out.includes(BODY40)) failures.push(`${rel}: keeps the key body`);
      checked++;
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length);
  });
});

describe("redact-credential-shape-rules / export tier is a superset", () => {
  it("redactString masks every secret of the shape rows and the NAME=value rows", async () => {
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const [input, frags] of SUPERSET_ROWS) {
        const out = mod.redactString(input);
        for (const f of frags) if (out.includes(f)) failures.push(`${rel}: ${input}: keeps ${f}`);
        checked++;
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * SUPERSET_ROWS.length);
  });

  it("redactString keeps no word that redactStringSecretsOnly masked, for every secret-bearing row", async () => {
    const failures = [];
    let compared = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const [input] of SUPERSET_ROWS) {
        const live = mod.redactStringSecretsOnly(input);
        if (live === input) failures.push(`${rel}: ${input}: live tier masked nothing`); // positive control
        const masked = input.split(/[\s"'=:,<>/]+/).filter((w) => w.length >= 3 && !live.includes(w));
        if (masked.length === 0) failures.push(`${rel}: ${input}: no removed word to compare`);
        const exported = mod.redactString(input);
        for (const w of masked) if (exported.includes(w)) failures.push(`${rel}: ${input}: export tier keeps ${w}`);
        compared++;
      }
    }
    expect(failures).toEqual([]);
    expect(compared).toBe(COPIES.length * SUPERSET_ROWS.length);
  });
});

describe("redact-credential-shape-rules / category labels survive", () => {
  it("the GitHub and Anthropic category labels survive beside every new shape in both tiers of every copy", async () => {
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const input of LABEL_ROWS) {
        for (const [tier, fn] of tiers(mod)) {
          const out = fn(input);
          const name = `${rel} ${tier}: ${input}`;
          if (!out.includes("[REDACTED-GH-TOKEN]")) failures.push(`${name}: lost [REDACTED-GH-TOKEN]`);
          if (!out.includes("[REDACTED-ANTHROPIC-KEY]")) failures.push(`${name}: lost [REDACTED-ANTHROPIC-KEY]`);
          if (out.includes(GHP)) failures.push(`${name}: keeps the GitHub token`);
          if (out.includes(SKANT)) failures.push(`${name}: keeps the Anthropic key`);
          checked++;
        }
      }
      for (const [tier, fn] of tiers(mod)) {
        const out = fn(LABEL_ROWS[0]);
        if (!out.includes("Bearer [REDACTED]")) failures.push(`${rel} ${tier}: row 0 lost Bearer [REDACTED]`);
        if (!out.includes("API_KEY=[REDACTED]")) failures.push(`${rel} ${tier}: row 0 lost API_KEY=[REDACTED]`);
      }
      if (!mod.redactString(LABEL_ROWS[4]).includes("[REDACTED-KEY]")) failures.push(`${rel} redactString: sk-proj- row lost [REDACTED-KEY]`);
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * LABEL_ROWS.length * 2);
  });
});

describe("redact-credential-shape-rules / bare keyword names", () => {
  it("a bare password, token or secret name has its value masked in both tiers of every copy and the planner", async () => {
    const list = await scrubbers();
    const { failures, checked } = maskFailures(list, BARE_NAME_ROWS);
    expect(failures).toEqual([]);
    expect(checked).toBe(list.length * BARE_NAME_ROWS.length);
  });

  it("a bare key name and every NAME=value row masked at HEAD stay masked in both tiers of every copy", async () => {
    const failures = [];
    const changed = [];
    let checked = 0;
    let controls = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const [tier, fn] of tiers(mod)) {
        for (const [input, frags] of COPY_NAME_ROWS) {
          const out = fn(input);
          if (typeof out !== "string" || !out.includes("[REDACTED")) failures.push(`${rel} ${tier}: ${input}: no redaction marker`);
          else for (const f of frags) if (out.includes(f)) failures.push(`${rel} ${tier}: ${input}: keeps ${f}`);
          checked++;
        }
      }
      // False-positive control: a non-secret NAME=value is left alone by the live tier.
      const plain = "NODE_ENV=production";
      const out = mod.redactStringSecretsOnly(plain);
      if (out !== plain) changed.push(`${rel}: ${plain} -> ${out}`);
      controls++;
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * 2 * COPY_NAME_ROWS.length);
    expect(changed).toEqual([]);
    expect(controls).toBe(COPIES.length);
  });
});

describe("redact-credential-shape-rules / write-telemetry boundary fixture", () => {
  it("Bearer plus the 8 lowercase fixture letters survives while 8 uppercase letters and the full fixture value are masked", async () => {
    const lower8 = FIXTURE.slice(0, 8);
    const upper8 = FIXTURE.slice(12, 20);
    const lead = "x".repeat(20);
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      // The witness control: the redactor alone cannot mask the cut prefix, so it leaks.
      const cut = mod.redactValueSecretsOnly(`${lead} Bearer ${lower8}`);
      if (!cut.includes(lower8)) failures.push(`${rel}: the lowercase cut prefix was masked`);
      // Why the fixture changed: 8 uppercase letters are token-shaped under R1.
      const upper = mod.redactValueSecretsOnly(`${lead} Bearer ${upper8}`);
      if (upper.includes(upper8)) failures.push(`${rel}: the uppercase 8-letter value survived`);
      const whole = mod.redactValueSecretsOnly(`x Bearer ${FIXTURE} tail`);
      if (!whole.includes("Bearer [REDACTED]")) failures.push(`${rel}: the full fixture lost Bearer [REDACTED]`);
      if (whole.includes(FIXTURE.slice(0, 4)) || whole.includes(FIXTURE.slice(12, 16))) failures.push(`${rel}: the full fixture leaks a fragment`);
      checked++;
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length);
  });

  it("the write-telemetry witness uses the R7 fixture and keeps its CLEAN_BOUNDARY outcome", () => {
    const src = fs.readFileSync(WITNESS, "utf8");
    const m = src.match(/^const BEARER_TOKEN = "([a-z]{12})" \+ "([A-Z]{12})";$/m);
    expect(m).not.toBeNull();
    expect(`${m[1]}${m[2]}`).toBe(FIXTURE);
    expect(src).toContain("  controlLeaked: [true, true],");
    expect(src).toContain("  leaks: [[], []],");
  });
});

describe("redact-credential-shape-rules / copies and imports", () => {
  it("the vendored and template copies are byte-identical to the telemetry source and the vendored copy imports nothing", () => {
    const [source, vendored, seed] = COPIES.map((f) => fs.readFileSync(f, "utf8"));
    expect(source.length).toBeGreaterThan(0);
    expect(vendored).toBe(source);
    expect(seed).toBe(source);
    expect(vendored).not.toMatch(/^\s*import\s/m);
    expect(vendored).not.toMatch(/\bimport\s*\(/);
  });

  it("planner.mjs adds no import and keeps its local STDERR_SECRET_PATTERNS list", () => {
    const src = fs.readFileSync(PLANNER, "utf8");
    const specs = [...src.matchAll(/^import\s[^;]*?\sfrom\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0); // positive control: the import scan found the header
    expect(specs.filter((s) => !HEAD_PLANNER_SPECIFIERS.includes(s))).toEqual([]);
    expect(specs.filter((s) => s.includes("redact"))).toEqual([]);
    expect(src).not.toMatch(/\bimport\s*\(\s*["'][^"']*redact/);
    expect(src).toContain("const STDERR_SECRET_PATTERNS = [");
  });
});

describe("redact-credential-shape-rules / research output", () => {
  it("redactValueSecretsOnly returns the AC3 prose answer unchanged and masks an appended short Bearer value", async () => {
    const answer = PROSE.join("\n");
    const unchanged = [];
    const failures = [];
    for (const [rel, mod] of await loadCopies()) {
      unchanged.push(mod.redactValueSecretsOnly({ answer }));
      const out = mod.redactValueSecretsOnly({ answer: `${answer}\nBearer ${SHORT.digit6}` });
      if (out.answer.includes(SHORT.digit6)) failures.push(`${rel}: keeps the appended Bearer value`);
      if (!out.answer.startsWith(answer)) failures.push(`${rel}: prose prefix changed`);
    }
    expect(unchanged).toEqual(COPIES.map(() => ({ answer })));
    expect(failures).toEqual([]);
  });

  // backlog.fix.redact-research-output-every-bearer-value: every AC2 short value, in every separator form.
  it("redactValueSecretsOnly masks every short Bearer value in every separator form appended to the AC3 prose in every copy", async () => {
    const answer = PROSE.join("\n");
    const failures = [];
    let checked = 0;
    for (const [rel, mod] of await loadCopies()) {
      for (const [input, fragments] of R1_ROWS) {
        const out = mod.redactValueSecretsOnly({ answer: `${answer}\n${input}` });
        checked++;
        for (const fragment of fragments) {
          if (out.answer.includes(fragment)) failures.push(`${rel}: ${JSON.stringify(input)}: keeps ${fragment}`);
        }
        if (!out.answer.startsWith(answer)) failures.push(`${rel}: ${JSON.stringify(input)}: prose prefix changed`);
      }
    }
    // R1_ROWS is every SHORT value times every bearerForms form, each row checking the value's core.
    expect(R1_ROWS).toHaveLength(25);
    expect(Object.keys(SHORT).length * bearerForms("v").length).toBe(25);
    expect(R1_ROWS.map(([, fragments]) => fragments)).toEqual(
      Object.values(SHORT).flatMap((v) => bearerForms(v).map(() => [core(v)])),
    );
    expect(failures).toEqual([]);
    expect(checked).toBe(COPIES.length * 25);
  });
});
