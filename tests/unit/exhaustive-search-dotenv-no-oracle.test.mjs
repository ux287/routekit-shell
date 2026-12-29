/**
 * backlog.security.exhaustive-search-dotenv-value-oracle: runExhaustiveSearch withholds dotenv
 * secret values at the primitive. No value text, no value-dependent count, a pattern-independent
 * dotenv_secret_values skip entry, and one shared isDotenvSecretPath classifier.
 *
 * Unit tier. Fixtures live in per-test temp dirs under os.tmpdir(), removed after each test.
 * This file spawns no subprocess itself (runExhaustiveSearch's own git anchor probe aside).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as barrel from "@routekit/rag";
import { runExhaustiveSearch, isDotenvSecretPath, EXHAUSTIVE_SKIP_REASONS } from "@routekit/rag/tools";

const VALUE = "sk-live-QA-CANARY-VALUE";
const NAME_LINE = "QA_CANARY_SECRET=[REDACTED — dotenv secret value withheld]";
const LINE_PLACEHOLDER = "[REDACTED — dotenv secret line withheld]";
const PROBES = ["QA_CANARY_SECRET", "=", "sk-live", "QA-CANARY-VALUE"];
const PAIRS = [["QA_CANARY_SECRET=sk-live", "QA_CANARY_SECRET=zz-none"], ["QA-CANARY", "ZZ-NONE"]];
const FIELDS = ["matchCount", "fileCount", "files", "results", "truncated", "skipped", "warnings"];
const pick = (r) => Object.fromEntries(FIELDS.map((k) => [k, r[k]]));
const base = (p) => path.basename(p);

let root;
const search = (opts) => runExhaustiveSearch(root, opts);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-dotenv-no-oracle-")));
  fs.writeFileSync(path.join(root, ".env"), `# a comment line\nQA_CANARY_SECRET=${VALUE}\n`);
  fs.writeFileSync(path.join(root, ".env.example"), "EXAMPLE_KEY=sk-example-placeholder\n");
  fs.writeFileSync(path.join(root, ".env.sample"), "SAMPLE_KEY=sk-example-sample\n");
  fs.writeFileSync(path.join(root, ".env.template"), "TEMPLATE_KEY=sk-example-template\n");
  fs.writeFileSync(path.join(root, "sample.mjs"), 'export const marker = "POSITIVE_CONTROL";\n');
  fs.mkdirSync(path.join(root, "clean"));
  fs.writeFileSync(path.join(root, "clean", "plain.mjs"), 'export const plain = "PLAIN_NEEDLE";\n');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("dotenv no-oracle at the primitive", () => {
  it("a value-bearing and a value-free pattern yield identical disclosure fields in results mode", () => {
    for (const [hit, miss] of PAIRS) {
      expect(pick(search({ pattern: hit, path: "." })), hit).toEqual(pick(search({ pattern: miss, path: "." })));
    }
  });
  it("a value-bearing and a value-free pattern yield identical disclosure fields in countOnly mode", () => {
    for (const [hit, miss] of PAIRS) {
      expect(pick(search({ pattern: hit, path: ".", countOnly: true })), hit).toEqual(pick(search({ pattern: miss, path: ".", countOnly: true })));
    }
  });
  it("never returns the secret value for any probe pattern in either mode", () => {
    expect(search({ pattern: "POSITIVE_CONTROL", path: "." }).matchCount).toBe(1); // positive control, same scope
    for (const pattern of PROBES) {
      for (const countOnly of [false, true]) {
        expect(JSON.stringify(search({ pattern, path: ".", countOnly })), `${pattern} countOnly=${countOnly}`).not.toContain(VALUE);
      }
    }
  });
});

describe("dotenv projection", () => {
  it("a variable NAME search returns the projected assignment line marked redacted", () => {
    const r = search({ pattern: "QA_CANARY_SECRET", path: "." });
    const envHits = r.results.filter((h) => base(h.file) === ".env");
    expect(envHits).toHaveLength(1);
    expect(envHits[0].line).toBe(2);
    expect(envHits[0].text).toBe(NAME_LINE);
    expect(envHits[0].redacted).toBe(true);
  });
  it("a non-assignment line is returned only as the line placeholder", () => {
    const r = search({ pattern: "REDACTED", path: ".env" });
    const comment = r.results.find((h) => h.line === 1);
    expect(comment.text).toBe(LINE_PLACEHOLDER);
    expect(comment.redacted).toBe(true);
    expect(search({ pattern: "comment", path: ".env" }).matchCount).toBe(0);
  });
  it("exempt dotenv templates are searched raw and not skipped", () => {
    const r = search({ pattern: "sk-example", path: "." });
    for (const name of [".env.example", ".env.sample", ".env.template"]) {
      const hit = r.results.find((h) => base(h.file) === name);
      expect(hit, name).toBeDefined();
      expect(hit.text, name).toBe(fs.readFileSync(path.join(root, name), "utf8").split("\n")[0]);
      expect(hit, name).not.toHaveProperty("redacted");
      expect(r.skipped.some((s) => base(s.path) === name), name).toBe(false);
    }
  });
});

describe("dotenv skip disclosure", () => {
  it("EXHAUSTIVE_SKIP_REASONS.DOTENV_SECRET_VALUES is dotenv_secret_values", () => {
    expect(EXHAUSTIVE_SKIP_REASONS.DOTENV_SECRET_VALUES).toBe("dotenv_secret_values");
  });
  it("every dotenv secret file is skipped whatever the pattern and exhaustive is false", () => {
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", ".env.local"), `LOCAL_KEY=${VALUE}\n`);
    for (const pattern of ["POSITIVE_CONTROL", "QA_CANARY_SECRET", "NO_SUCH_TOKEN_QA"]) {
      const r = search({ pattern, path: "." });
      const dotenvSkips = r.skipped.filter((s) => s.reason === "dotenv_secret_values").map((s) => base(s.path)).sort();
      expect(dotenvSkips, pattern).toEqual([".env", ".env.local"]);
      expect(r.exhaustive, pattern).toBe(false);
    }
  });
});

describe("shared dotenv classifier", () => {
  it("isDotenvSecretPath is case-insensitive, exempts the templates, follows symlinks and never throws", () => {
    fs.mkdirSync(path.join(root, "upper"));
    fs.writeFileSync(path.join(root, "upper", ".ENV"), "K=v\n");
    fs.mkdirSync(path.join(root, "link"));
    fs.symlinkSync(path.join(root, ".env"), path.join(root, "link", "cfg.txt"));
    expect(isDotenvSecretPath(path.join(root, ".env"))).toBe(true);
    expect(isDotenvSecretPath(path.join(root, "upper", ".ENV"))).toBe(true);
    expect(isDotenvSecretPath(path.join(root, "link", "cfg.txt"))).toBe(true);
    for (const n of [".env.example", ".ENV.EXAMPLE", ".Env.Sample", ".env.TEMPLATE"]) {
      expect(isDotenvSecretPath(path.join(root, n)), n).toBe(false);
    }
    expect(isDotenvSecretPath(path.join(root, "sample.mjs"))).toBe(false);
    expect(() => isDotenvSecretPath(path.join(root, "no-such-dir", ".env.local"))).not.toThrow();
    expect(isDotenvSecretPath(path.join(root, "no-such-dir", ".env.local"))).toBe(true);
  });
  it("the search projects .ENV, .env.local and an ordinary-named symlink to .env", () => {
    fs.mkdirSync(path.join(root, "upper"));
    fs.writeFileSync(path.join(root, "upper", ".ENV"), `QA_CANARY_SECRET=${VALUE}\n`);
    fs.mkdirSync(path.join(root, "local"));
    fs.writeFileSync(path.join(root, "local", ".env.local"), `QA_CANARY_SECRET=${VALUE}\n`);
    fs.mkdirSync(path.join(root, "link"));
    fs.symlinkSync(path.join(root, ".env"), path.join(root, "link", "cfg.txt"));
    for (const scope of ["upper", "local", "link"]) {
      const r = search({ pattern: "QA_CANARY_SECRET", path: scope });
      expect(r.results, scope).toHaveLength(1);
      expect(r.results[0].text, scope).toBe(NAME_LINE);
      expect(r.results[0].redacted, scope).toBe(true);
      expect(JSON.stringify(r), scope).not.toContain(VALUE);
    }
  });
  it("isDotenvSecretPath is reachable through the @routekit/rag barrel", () => {
    expect(barrel.isDotenvSecretPath).toBeTypeOf("function");
    expect(barrel.isDotenvSecretPath).toBe(isDotenvSecretPath);
  });
});

describe("scopes without a dotenv secret file", () => {
  it("are searched verbatim with exhaustive true and no skipped entry", () => {
    const r = search({ pattern: "PLAIN_NEEDLE", path: "clean" });
    expect(r.exhaustive).toBe(true);
    expect(r.skipped).toEqual([]);
    expect(r.results).toHaveLength(1);
    expect(r.results[0].text).toBe('export const plain = "PLAIN_NEEDLE";');
    expect(r.results[0]).not.toHaveProperty("redacted");
  });
});
