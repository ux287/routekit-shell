/**
 * backlog.fix.write-telemetry-preview-non-string-and-newline-split
 *
 * track-write-telemetry must still record a write, with an empty preview, when Edit, Write or MultiEdit
 * carries a non-string preview field, and its Write and NotebookEdit first-line previews must not leave a
 * fragment of a secret split by the first line break. Every hook run is a real spawn of the canonical hook
 * against a temp project with a temp HOME. Every secret is synthetic and assembled at runtime.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactValueSecretsOnly } from "../../packages/hooks/lib/redact.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REL = path.join("system", "track-write-telemetry.mjs");
const CANONICAL = path.join(REPO, "packages", "hooks", REL);
const TEMPLATE = path.join(REPO, "templates", "generic", ".routekit", "hooks", REL);
const DEPLOYED = path.join(REPO, ".routekit", "hooks", REL);
const offRail = fs.existsSync(path.join(REPO, ".routekit", "hooks.bak"));
const SPAWN_TIMEOUT = 15_000;
const BOUNDARY = 120;
const PROJECT_ID = "wtn-fixture";

const MARKER = "wtn-nonstring-marker";
const ANT_PREFIX = "sk" + "-ant-";
const ANT_HEAD = "QWZRTY"; // 6 body characters on the first line: fewer than the 8 the Anthropic rule needs
const ANT_KEY = ANT_PREFIX + ANT_HEAD + "VXPLMNQWZRTY";
const BEARER_HEAD = "qzxwvtsr"; // 8 lowercase letters on the first line: fewer than 12, and word-shaped
const BEARER_VALUE = BEARER_HEAD + "pnmlqzxw";
const BEARER_TOKEN = "QZXWVTSRPNML" + "QZXWVTSRPNML";
const SECOND_KEY = ANT_PREFIX + "HJKFGBNUHJKFGBNU";
const GH_TOKEN = "ghp" + "_" + "SYNTHETIC" + "0".repeat(27);

const SPLITS = [
  { kind: "anthropic", secret: ANT_KEY, head: ANT_PREFIX + ANT_HEAD, tail: ANT_KEY.slice(ANT_PREFIX.length + ANT_HEAD.length) },
  { kind: "bearer", secret: BEARER_VALUE, head: `Bearer ${BEARER_HEAD}`, tail: BEARER_VALUE.slice(BEARER_HEAD.length) },
];
const BREAKS = [
  ["lf", "\n"],
  ["crlf", "\r\n"],
];
const splitText = (split, brk) => `x = ${split.head}${brk}${split.tail} ;\nthird line`;

const NON_STRING = { number: 42, boolean: true, object: { note: MARKER, key: ANT_KEY }, array: [MARKER, ANT_KEY] };

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function tempHomeEnv() {
  const home = tmp("wtn-home-");
  const xdg = path.join(home, ".config");
  fs.mkdirSync(xdg, { recursive: true });
  return { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg };
}

function runHook(dir, envelope) {
  return spawnSync(process.execPath, [CANONICAL], {
    cwd: dir,
    input: JSON.stringify(envelope),
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: dir,
      ROUTEKIT_PROJECT_ROOT: dir,
      RKS_GUARDRAILS: "on",
      RKS_PROJECT_ID: PROJECT_ID,
      ...tempHomeEnv(),
    },
  });
}

function bytesOf(dir) {
  const telemetryDir = path.join(dir, ".rks", "telemetry");
  if (!fs.existsSync(telemetryDir)) return "";
  return fs
    .readdirSync(telemetryDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => fs.readFileSync(path.join(telemetryDir, name), "utf8"))
    .join("\n");
}

const writeRecords = (bytes) =>
  bytes
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.type === "dispatcher.direct_write");

function fragmentsIn(text, secret) {
  const hits = [];
  for (let i = 0; i + 4 <= secret.length; i++) {
    const gram = secret.slice(i, i + 4);
    if (text.includes(gram)) hits.push(gram);
  }
  return hits;
}

function run(prefix, envelope) {
  const dir = tmp(prefix);
  const res = runHook(dir, envelope);
  const bytes = bytesOf(dir);
  const records = writeRecords(bytes);
  return { status: res.status, records: records.length, change: records[0]?.payload?.change, bytes };
}

function straddle(kind) {
  const secretText = kind === "anthropic" ? ANT_KEY : `Bearer ${BEARER_TOKEN}`;
  const inside = kind === "anthropic" ? "sk-ant-".length + 6 : "Bearer ".length + 8;
  const lead = "x".repeat(BOUNDARY - inside - 1) + " ";
  return `${lead}${secretText} tail`;
}

const firstLineEnvelope = (tool, text) =>
  tool === "Write"
    ? { tool_name: "Write", tool_input: { file_path: "src/plain.txt", content: text } }
    : { tool_name: "NotebookEdit", tool_input: { notebook_path: "src/nb.ipynb", cell_id: "c1", new_source: text, edit_mode: "replace" } };

describe("AC1 Edit non-string fields", () => {
  it("a non-string old_string or new_string previews as an empty string and the record is still written", () => {
    const sibling = `wtn-sibling ${"y".repeat(150)}`;
    const fields = [
      ["old_string", "old", "new_string", "new"],
      ["new_string", "new", "old_string", "old"],
    ];
    const results = [];
    for (const [field, key, other, otherKey] of fields) {
      for (const [shape, value] of Object.entries(NON_STRING)) {
        const r = run(`wtn-a1-${key}-${shape}-`, { tool_name: "Edit", tool_input: { file_path: "src/plain.txt", [field]: value, [other]: sibling } });
        results.push({ status: r.status, records: r.records, own: r.change?.[key], sibling: r.change?.[otherKey] });
      }
    }
    expect(results).toHaveLength(8);
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(0));
    expect(results.map((r) => r.records)).toEqual(Array(8).fill(1));
    expect(results.map((r) => r.own)).toEqual(Array(8).fill(""));
    expect(results.map((r) => r.sibling)).toEqual(Array(8).fill(redactValueSecretsOnly(sibling).slice(0, BOUNDARY)));
  });
});

describe("AC2 Write non-string content", () => {
  it("a non-string content previews as an empty string with length 0 and the record is still written", () => {
    const results = [];
    for (const [shape, value] of Object.entries(NON_STRING)) {
      const r = run(`wtn-a2-${shape}-`, { tool_name: "Write", tool_input: { file_path: "src/plain.txt", content: value } });
      results.push({ status: r.status, records: r.records, preview: r.change?.preview, length: r.change?.length });
    }
    expect(results).toHaveLength(4);
    expect(results).toEqual(Array(4).fill({ status: 0, records: 1, preview: "", length: 0 }));
  });
});

describe("AC3 no byte of a non-string value reaches disk", () => {
  it("an object or array value leaves neither its marker nor any 4-character fragment of its secret in the telemetry bytes", () => {
    const cases = [];
    for (const shape of ["object", "array"]) {
      cases.push([`edit-old-${shape}`, { tool_name: "Edit", tool_input: { file_path: "src/plain.txt", old_string: NON_STRING[shape], new_string: "b" } }]);
      cases.push([`edit-new-${shape}`, { tool_name: "Edit", tool_input: { file_path: "src/plain.txt", old_string: "a", new_string: NON_STRING[shape] } }]);
      cases.push([`write-${shape}`, { tool_name: "Write", tool_input: { file_path: "src/plain.txt", content: NON_STRING[shape] } }]);
    }
    const results = cases.map(([name, envelope]) => {
      const r = run(`wtn-a3-${name}-`, envelope);
      return { name, records: r.records, marker: r.bytes.includes(MARKER), fragments: fragmentsIn(r.bytes, ANT_KEY) };
    });
    expect(results).toHaveLength(6);
    expect(results.map((r) => r.records)).toEqual(Array(6).fill(1));
    expect(results.filter((r) => r.marker).map((r) => r.name)).toEqual([]);
    expect(results.filter((r) => r.fragments.length > 0).map((r) => r.name)).toEqual([]);
  });
});

describe("AC4 newline-split secret", () => {
  it("Write and NotebookEdit previews end in a redaction marker and leave no fragment on disk for both secret shapes and both line breaks", () => {
    const results = [];
    for (const tool of ["Write", "NotebookEdit"]) {
      for (const split of SPLITS) {
        for (const [brkName, brk] of BREAKS) {
          const r = run(`wtn-a4-${tool}-${split.kind}-${brkName}-`, firstLineEnvelope(tool, splitText(split, brk)));
          const preview = typeof r.change?.preview === "string" ? r.change.preview.replace(/\r$/, "") : null;
          results.push({
            name: `${tool}/${split.kind}/${brkName}`,
            status: r.status,
            records: r.records,
            endsRedacted: preview !== null && preview.endsWith("[REDACTED]"),
            fragments: fragmentsIn(r.bytes, split.secret),
          });
        }
      }
    }
    expect(results).toHaveLength(8);
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(0));
    expect(results.map((r) => r.records)).toEqual(Array(8).fill(1));
    expect(results.filter((r) => !r.endsRedacted).map((r) => r.name)).toEqual([]);
    expect(results.filter((r) => r.fragments.length > 0).map((r) => r.name)).toEqual([]);
  });

  it("control - the first line redacted on its own leaks a fragment for every split input", () => {
    const results = [];
    for (const split of SPLITS) {
      for (const [brkName, brk] of BREAKS) {
        const firstLine = splitText(split, brk).split("\n")[0];
        results.push({ name: `${split.kind}/${brkName}`, leaked: fragmentsIn(redactValueSecretsOnly(firstLine), split.secret).length > 0 });
      }
    }
    expect(results).toHaveLength(4);
    expect(results.filter((r) => !r.leaked).map((r) => r.name)).toEqual([]);
  });
});

describe("AC5 a line break that splits no secret", () => {
  it("Write and NotebookEdit previews equal the redacted content, first line, sliced to 120", () => {
    const inputs = ["const a = 1;\nconst b = 2;", `${straddle("anthropic")}\nsecond line`, `${straddle("bearer")}\nsecond line`];
    const results = [];
    for (const tool of ["Write", "NotebookEdit"]) {
      for (const [i, text] of inputs.entries()) {
        const r = run(`wtn-a5-${tool}-${i}-`, firstLineEnvelope(tool, text));
        results.push({ status: r.status, records: r.records, matches: r.change?.preview === redactValueSecretsOnly(text).split("\n")[0].slice(0, BOUNDARY) });
      }
    }
    expect(results).toHaveLength(6);
    expect(results).toEqual(Array(6).fill({ status: 0, records: 1, matches: true }));
  });

  it("a first line ending in a complete token the redactor already masks keeps that token's marker", () => {
    const text = `wtn-gh ${GH_TOKEN}\nsecond line`;
    const results = [];
    for (const tool of ["Write", "NotebookEdit"]) {
      const r = run(`wtn-a5-gh-${tool}-`, firstLineEnvelope(tool, text));
      results.push({
        status: r.status,
        records: r.records,
        marker: String(r.change?.preview).includes("[REDACTED-GH-TOKEN]"),
        raw: r.bytes.includes(GH_TOKEN) || r.bytes.includes("SYNTHETIC"),
      });
    }
    expect(results).toHaveLength(2);
    expect(results).toEqual(Array(2).fill({ status: 0, records: 1, marker: true, raw: false }));
  });
});

describe("AC6 MultiEdit with two edits", () => {
  it("only edits[0] is previewed and nothing from edits[1] reaches disk", () => {
    const first = { old_string: straddle("anthropic"), new_string: straddle("bearer") };
    const second = { old_string: `${MARKER} ${SECOND_KEY}`, new_string: `${SECOND_KEY} ${MARKER}` };
    const r = run("wtn-a6-", { tool_name: "MultiEdit", tool_input: { file_path: "src/plain.txt", edits: [first, second] } });
    expect(r.status).toBe(0);
    expect(r.records).toBe(1);
    expect(r.change.edits).toBe(2);
    expect(r.change.old).toBe(redactValueSecretsOnly(first.old_string).slice(0, BOUNDARY));
    expect(r.change.new).toBe(redactValueSecretsOnly(first.new_string).slice(0, BOUNDARY));
    expect(r.bytes.includes(MARKER)).toBe(false);
    expect(fragmentsIn(r.bytes, SECOND_KEY.slice(ANT_PREFIX.length))).toEqual([]);
  });
});

describe("AC7 MultiEdit non-string fields in edits[0]", () => {
  it("a non-string old_string or new_string in edits[0] previews as an empty string", () => {
    const shapes = { number: 42, object: { note: MARKER }, array: [MARKER] };
    const results = [];
    for (const [field, key] of [
      ["old_string", "old"],
      ["new_string", "new"],
    ]) {
      for (const [shape, value] of Object.entries(shapes)) {
        const edit = { old_string: "a", new_string: "b", [field]: value };
        const r = run(`wtn-a7-${key}-${shape}-`, { tool_name: "MultiEdit", tool_input: { file_path: "src/plain.txt", edits: [edit] } });
        results.push({ status: r.status, records: r.records, own: r.change?.[key] });
      }
    }
    expect(results).toHaveLength(6);
    expect(results).toEqual(Array(6).fill({ status: 0, records: 1, own: "" }));
  });

  // backlog.fix.write-telemetry-multiedit-nonstring-sibling-and-disk
  const MULTI_FIELDS = [
    ["old_string", "old", "new_string", "new"],
    ["new_string", "new", "old_string", "old"],
  ];

  it("the string sibling of a non-string field in edits[0] is previewed as its redacted value cut to 120 characters", () => {
    const sibling = `wtn-multi-sibling ${ANT_KEY} ${"y".repeat(150)}`;
    const expected = redactValueSecretsOnly(sibling).slice(0, 120);
    const results = [];
    for (const [field, key, other, otherKey] of MULTI_FIELDS) {
      for (const [shape, value] of Object.entries(NON_STRING)) {
        const edit = { [other]: sibling, [field]: value };
        const r = run(`wtn-a7s-${key}-${shape}-`, { tool_name: "MultiEdit", tool_input: { file_path: "src/plain.txt", edits: [edit] } });
        results.push({ status: r.status, records: r.records, own: r.change?.[key], sibling: r.change?.[otherKey] });
      }
    }
    // Control: the sibling is longer than the cut and its secret is masked, so the expectation is not raw text.
    expect(sibling.length).toBeGreaterThan(120);
    expect(expected).not.toContain(ANT_KEY);
    expect(results).toHaveLength(MULTI_FIELDS.length * Object.keys(NON_STRING).length);
    expect(results).toHaveLength(8);
    expect(results).toEqual(Array(8).fill({ status: 0, records: 1, own: "", sibling: expected }));
  });

  it("an object or array value in edits[0] leaves neither its marker nor any 4-character fragment of its secret in the telemetry bytes", () => {
    const results = [];
    const controls = [];
    for (const [field, key, other] of MULTI_FIELDS) {
      for (const shape of ["object", "array"]) {
        const value = NON_STRING[shape];
        controls.push(JSON.stringify(value).includes(MARKER) && JSON.stringify(value).includes(ANT_KEY));
        const edit = { [other]: "a", [field]: value };
        const r = run(`wtn-a7d-${key}-${shape}-`, { tool_name: "MultiEdit", tool_input: { file_path: "src/plain.txt", edits: [edit] } });
        results.push({
          status: r.status,
          records: r.records,
          marker: r.bytes.includes(MARKER),
          fragments: fragmentsIn(r.bytes, ANT_KEY.slice(ANT_PREFIX.length)),
        });
      }
    }
    // Positive control: each value carries the marker and the secret, so their absence on disk is not vacuous.
    expect(controls).toEqual([true, true, true, true]);
    expect(results).toHaveLength(4);
    expect(results).toEqual(Array(4).fill({ status: 0, records: 1, marker: false, fragments: [] }));
  });
});

describe("AC8 three copies", () => {
  it("canonical and template copies are byte-identical", () => {
    const canonical = fs.readFileSync(CANONICAL, "utf8");
    expect(canonical.length).toBeGreaterThan(0);
    expect(fs.readFileSync(TEMPLATE, "utf8")).toBe(canonical);
  });

  // The deployed .routekit/hooks tree is legitimately stale while an off-rail session is active.
  it.skipIf(offRail)("deployed copy is byte-identical to canonical", () => {
    const canonical = fs.readFileSync(CANONICAL, "utf8");
    expect(canonical.length).toBeGreaterThan(0);
    expect(fs.readFileSync(DEPLOYED, "utf8")).toBe(canonical);
  });
});
