/**
 * backlog.fix.write-telemetry-preview-redact-before-truncate
 *
 * track-write-telemetry must redact each full preview string with redactValueSecretsOnly BEFORE
 * cutting it to the first line / 120 characters, so a secret straddling the cut leaves no
 * fragment in the telemetry file. Every assertion reads the bytes the spawned hook wrote.
 *
 * SYNTHETIC SECRETS ONLY, assembled at runtime. Secret bodies use uppercase non-hex letters so no
 * 4-character substring can collide with a record id (lowercase hex) or a timestamp (digits).
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactValueSecretsOnly } from "../../packages/hooks/lib/redact.mjs";
import { appendTelemetry } from "../../packages/hooks/system/hook-output.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REL = path.join("system", "track-write-telemetry.mjs");
const CANONICAL = path.join(REPO, "packages", "hooks", REL);
const TEMPLATE = path.join(REPO, "templates", "generic", ".routekit", "hooks", REL);
const DEPLOYED = path.join(REPO, ".routekit", "hooks", REL);
const offRail = fs.existsSync(path.join(REPO, ".routekit", "hooks.bak"));
const SPAWN_TIMEOUT = 15_000;
const BOUNDARY = 120;
const PROJECT_ID = "wtp-fixture";

const ANT_KEY = "sk" + "-ant-" + "QWZRTYVXPLMN" + "QWZRTYVXPLMN";
const BEARER_TOKEN = "qzxwvtsrpnml" + "QZXWVTSRPNML";
const SECRETS = { anthropic: ANT_KEY, bearer: BEARER_TOKEN };
const KINDS = ["anthropic", "bearer"];

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const eventsFile = (dir) =>
  path.join(dir, ".rks", "telemetry", `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
const bytesOf = (dir) => (fs.existsSync(eventsFile(dir)) ? fs.readFileSync(eventsFile(dir), "utf8") : "");
const writeRecords = (dir) =>
  bytesOf(dir)
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.type === "dispatcher.direct_write");

function tempHomeEnv() {
  const home = tmp("wtp-home-");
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

function envelopeFor(tool, text) {
  if (tool === "Edit") return { tool_name: "Edit", tool_input: { file_path: "src/plain.txt", old_string: text, new_string: text } };
  if (tool === "Write") return { tool_name: "Write", tool_input: { file_path: "src/plain.txt", content: `${text}\nsecond line` } };
  if (tool === "MultiEdit") {
    return { tool_name: "MultiEdit", tool_input: { file_path: "src/plain.txt", edits: [{ old_string: text, new_string: text }] } };
  }
  return {
    tool_name: "NotebookEdit",
    tool_input: { notebook_path: "src/nb.ipynb", cell_id: "c1", new_source: `${text}\nsecond line`, edit_mode: "replace" },
  };
}

/** A single-line string whose secret VALUE is cut by the 120-character boundary. */
function straddle(kind) {
  const secretText = kind === "anthropic" ? ANT_KEY : `Bearer ${BEARER_TOKEN}`;
  // Characters of secretText inside the window: sk-ant- plus 6 (< 8 the redactor needs), or Bearer plus 8 lowercase letters (< 12 and not token-shaped, so no Bearer rule can mask the cut).
  const inside = kind === "anthropic" ? "sk-ant-".length + 6 : "Bearer ".length + 8;
  const lead = "x".repeat(BOUNDARY - inside - 1) + " ";
  return `${lead}${secretText} tail`;
}

/** Every 4-character substring of `secret` that occurs in `text`. */
function fragmentsIn(text, secret) {
  const hits = [];
  for (let i = 0; i + 4 <= secret.length; i++) {
    const gram = secret.slice(i, i + 4);
    if (text.includes(gram)) hits.push(gram);
  }
  return hits;
}

function stringsIn(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (value && typeof value === "object") for (const v of Object.values(value)) stringsIn(v, out);
  return out;
}

function boundaryResults(tool) {
  const results = [];
  for (const kind of KINDS) {
    const dir = tmp(`wtp-b-${tool}-`);
    const text = straddle(kind);
    const secret = SECRETS[kind];
    const res = runHook(dir, envelopeFor(tool, text));
    const bytes = bytesOf(dir);
    results.push({
      kind,
      status: res.status,
      records: writeRecords(dir).length,
      previewSeen: bytes.includes("x".repeat(20)),
      controlLeaks: fragmentsIn(redactValueSecretsOnly(text.slice(0, BOUNDARY)), secret).length,
      leaks: fragmentsIn(bytes, secret),
    });
  }
  return results;
}

/** Shape the per-case results for one after-the-loop assertion, case count included. */
function boundarySummary(results) {
  return {
    checked: results.length,
    kinds: results.map((r) => r.kind),
    statuses: results.map((r) => r.status),
    records: results.map((r) => r.records),
    previewSeen: results.map((r) => r.previewSeen),
    controlLeaked: results.map((r) => r.controlLeaks > 0),
    leaks: results.map((r) => r.leaks),
  };
}

const CLEAN_BOUNDARY = {
  checked: 2,
  kinds: ["anthropic", "bearer"],
  statuses: [0, 0],
  records: [1, 1],
  previewSeen: [true, true],
  controlLeaked: [true, true],
  leaks: [[], []],
};

function insideResult(tool) {
  const dir = tmp(`wtp-i-${tool}-`);
  const text = `wtp-inside-marker ${ANT_KEY} Bearer ${BEARER_TOKEN} end`;
  const res = runHook(dir, envelopeFor(tool, text));
  const bytes = bytesOf(dir);
  return {
    textLength: text.length,
    status: res.status,
    records: writeRecords(dir).length,
    marker: bytes.includes("wtp-inside-marker"),
    antPlaceholder: bytes.includes("[REDACTED-ANTHROPIC-KEY]"),
    bearerPlaceholder: bytes.includes("Bearer [REDACTED]"),
    antLeaks: fragmentsIn(bytes, ANT_KEY),
    bearerLeaks: fragmentsIn(bytes, BEARER_TOKEN),
  };
}

const MASKED_INSIDE = {
  fitsWindow: true,
  status: 0,
  records: 1,
  marker: true,
  antPlaceholder: true,
  bearerPlaceholder: true,
  antLeaks: [],
  bearerLeaks: [],
};

const insideSummary = ({ textLength, ...rest }) => ({ fitsWindow: textLength <= BOUNDARY, ...rest });

const savedEnv = { CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, RKS_PROJECT_ID: process.env.RKS_PROJECT_ID };
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("AC1 redact then truncate", () => {
  it("Edit previews equal the redacted full string sliced to 120", () => {
    const dir = tmp("wtp-a1-edit-");
    const oldStr = straddle("anthropic");
    const newStr = straddle("bearer");
    const res = runHook(dir, { tool_name: "Edit", tool_input: { file_path: "src/plain.txt", old_string: oldStr, new_string: newStr } });
    expect(res.status).toBe(0);
    const recs = writeRecords(dir);
    expect(recs).toHaveLength(1);
    expect(recs[0].payload.change.old).toBe(redactValueSecretsOnly(oldStr).slice(0, BOUNDARY));
    expect(recs[0].payload.change.new).toBe(redactValueSecretsOnly(newStr).slice(0, BOUNDARY));
  });

  it("Write preview equals the redacted full content, first line, sliced to 120", () => {
    const dir = tmp("wtp-a1-write-");
    const content = `${straddle("anthropic")}\nsecond line`;
    const res = runHook(dir, { tool_name: "Write", tool_input: { file_path: "src/plain.txt", content } });
    expect(res.status).toBe(0);
    const recs = writeRecords(dir);
    expect(recs).toHaveLength(1);
    expect(recs[0].payload.change.preview).toBe(redactValueSecretsOnly(content).split("\n")[0].slice(0, BOUNDARY));
  });

  it("MultiEdit previews equal the redacted full strings sliced to 120", () => {
    const dir = tmp("wtp-a1-multi-");
    const oldStr = straddle("anthropic");
    const newStr = straddle("bearer");
    const res = runHook(dir, {
      tool_name: "MultiEdit",
      tool_input: { file_path: "src/plain.txt", edits: [{ old_string: oldStr, new_string: newStr }] },
    });
    expect(res.status).toBe(0);
    const recs = writeRecords(dir);
    expect(recs).toHaveLength(1);
    const strings = stringsIn(recs[0].payload.change);
    expect(strings).toContain(redactValueSecretsOnly(oldStr).slice(0, BOUNDARY));
    expect(strings).toContain(redactValueSecretsOnly(newStr).slice(0, BOUNDARY));
  });

  it("NotebookEdit preview equals the redacted full new_source, first line, sliced to 120", () => {
    const dir = tmp("wtp-a1-nb-");
    const source = `${straddle("bearer")}\nsecond line`;
    const res = runHook(dir, envelopeFor("NotebookEdit", straddle("bearer")));
    expect(res.status).toBe(0);
    const recs = writeRecords(dir);
    expect(recs).toHaveLength(1);
    expect(stringsIn(recs[0].payload.change)).toContain(redactValueSecretsOnly(source).split("\n")[0].slice(0, BOUNDARY));
  });
});

describe("AC2 secret cut by the 120-character boundary", () => {
  it("Edit leaves no 4-character fragment on disk", () => {
    expect(boundarySummary(boundaryResults("Edit"))).toEqual(CLEAN_BOUNDARY);
  });
  it("Write leaves no 4-character fragment on disk", () => {
    expect(boundarySummary(boundaryResults("Write"))).toEqual(CLEAN_BOUNDARY);
  });
  it("MultiEdit leaves no 4-character fragment on disk", () => {
    expect(boundarySummary(boundaryResults("MultiEdit"))).toEqual(CLEAN_BOUNDARY);
  });
  it("NotebookEdit leaves no 4-character fragment on disk", () => {
    expect(boundarySummary(boundaryResults("NotebookEdit"))).toEqual(CLEAN_BOUNDARY);
  });
});

describe("AC3 secret wholly inside the window", () => {
  it("Edit masks both secret shapes on disk", () => {
    expect(insideSummary(insideResult("Edit"))).toEqual(MASKED_INSIDE);
  });
  it("Write masks both secret shapes on disk", () => {
    expect(insideSummary(insideResult("Write"))).toEqual(MASKED_INSIDE);
  });
  it("MultiEdit masks both secret shapes on disk", () => {
    expect(insideSummary(insideResult("MultiEdit"))).toEqual(MASKED_INSIDE);
  });
  it("NotebookEdit masks both secret shapes on disk", () => {
    expect(insideSummary(insideResult("NotebookEdit"))).toEqual(MASKED_INSIDE);
  });
});

describe("AC4 second layer and raw length", () => {
  it("appendTelemetry still redacts the whole record on disk", () => {
    const dir = tmp("wtp-a4-at-");
    process.env.CLAUDE_PROJECT_DIR = dir;
    process.env.RKS_PROJECT_ID = PROJECT_ID;
    appendTelemetry({ type: "wtp.second_layer", note: `wtp-second-layer ${ANT_KEY} Bearer ${BEARER_TOKEN}` });
    const bytes = bytesOf(dir);
    expect(bytes).toContain("wtp-second-layer");
    expect(bytes).toContain("[REDACTED-ANTHROPIC-KEY]");
    expect(bytes).toContain("Bearer [REDACTED]");
    expect(bytes).not.toContain(ANT_KEY);
    expect(bytes).not.toContain(BEARER_TOKEN);
  });

  it("Write and NotebookEdit length fields report the raw length", () => {
    const text = `wtp-length ${ANT_KEY}`;
    const raw = `${text}\nsecond line`;
    const results = [];
    for (const tool of ["Write", "NotebookEdit"]) {
      const dir = tmp(`wtp-a4-len-${tool}-`);
      const res = runHook(dir, envelopeFor(tool, text));
      const recs = writeRecords(dir);
      results.push({ tool, status: res.status, records: recs.length, length: recs[0]?.payload?.change?.length });
    }
    expect(redactValueSecretsOnly(raw).length).not.toBe(raw.length);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.status)).toEqual([0, 0]);
    expect(results.map((r) => r.records)).toEqual([1, 1]);
    expect(results.map((r) => r.length)).toEqual([raw.length, raw.length]);
  });
});

describe("AC5 three copies", () => {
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
