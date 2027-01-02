/**
 * backlog.security.exhaustive-search-dotenv-value-oracle, tightened by
 * backlog.fix.agent-read-tools-honor-read-policy: runExhaustiveSearch never reads a .env* file. No value
 * text, no value-dependent count, a pattern-independent content_withheld skip entry, a refused .env*
 * scope, and isDotenvSecretPath still exported unchanged.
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
const DOTENV_FILES = [".env", ".env.example", ".env.sample", ".env.template"];
const toPosix = (p) => String(p).split(path.sep).join("/");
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

describe("dotenv files are withheld, never read", () => {
  it("a variable NAME search returns no .env hit and lists .env as content_withheld", () => {
    const r = search({ pattern: "QA_CANARY_SECRET", path: "." });
    expect(r.results).toEqual([]);
    expect(r.matchCount).toBe(0);
    expect(r.skipped).toContainEqual({ path: ".env", reason: "content_withheld" });
    expect(JSON.stringify(r)).not.toContain('"redacted":true');
  });
  it("a search aimed at .env is refused outright in full and countOnly mode and names the scope", () => {
    expect(() => search({ pattern: "REDACTED", path: ".env" })).toThrow(/refused: \.env /);
    expect(() => search({ pattern: "comment", path: ".env", countOnly: true })).toThrow(/refused: \.env /);
  });
  it("the .env.example, .env.sample and .env.template files are withheld too, not searched", () => {
    const r = search({ pattern: "sk-example", path: "." });
    const withheld = r.skipped.filter((s) => s.reason === "content_withheld").map((s) => base(s.path)).sort();
    expect(withheld).toEqual([...DOTENV_FILES].sort());
    expect(r.results).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("sk-example-");
  });
});

describe("dotenv skip disclosure", () => {
  it("EXHAUSTIVE_SKIP_REASONS has CONTENT_WITHHELD and no DOTENV_SECRET_VALUES", () => {
    expect(EXHAUSTIVE_SKIP_REASONS.CONTENT_WITHHELD).toBe("content_withheld");
    expect("DOTENV_SECRET_VALUES" in EXHAUSTIVE_SKIP_REASONS).toBe(false);
    expect(Object.values(EXHAUSTIVE_SKIP_REASONS)).not.toContain("dotenv_secret_values");
  });
  it("every .env* file is withheld whatever the pattern and exhaustive is false", () => {
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", ".env.local"), `LOCAL_KEY=${VALUE}\n`);
    const patterns = ["POSITIVE_CONTROL", "QA_CANARY_SECRET", "NO_SUCH_TOKEN_QA"];
    const outcomes = patterns.map((pattern) => {
      const r = search({ pattern, path: "." });
      return {
        pattern,
        withheld: r.skipped.filter((s) => s.reason === "content_withheld").map((s) => toPosix(s.path)).sort(),
        exhaustive: r.exhaustive,
        leaked: JSON.stringify(r).includes(VALUE),
      };
    });
    expect(outcomes).toEqual(patterns.map((pattern) => ({
      pattern, withheld: [".env", ".env.example", ".env.sample", ".env.template", "sub/.env.local"], exhaustive: false, leaked: false,
    })));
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
  it("the search withholds .ENV, .env.local and an ordinary-named symlink to .env without reading them", () => {
    fs.mkdirSync(path.join(root, "upper"));
    fs.writeFileSync(path.join(root, "upper", ".ENV"), `QA_CANARY_SECRET=${VALUE}\n`);
    fs.mkdirSync(path.join(root, "local"));
    fs.writeFileSync(path.join(root, "local", ".env.local"), `QA_CANARY_SECRET=${VALUE}\n`);
    fs.mkdirSync(path.join(root, "link"));
    fs.symlinkSync(path.join(root, ".env"), path.join(root, "link", "cfg.txt"));
    const scopes = ["upper", "local", "link"];
    const outcomes = scopes.map((scope) => {
      const r = search({ pattern: "QA_CANARY_SECRET", path: scope });
      return {
        scope,
        matchCount: r.matchCount,
        results: r.results,
        withheld: r.skipped.filter((s) => s.reason === "content_withheld").length,
        leaked: JSON.stringify(r).includes(VALUE),
      };
    });
    expect(outcomes).toEqual(scopes.map((scope) => ({ scope, matchCount: 0, results: [], withheld: 1, leaked: false })));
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
