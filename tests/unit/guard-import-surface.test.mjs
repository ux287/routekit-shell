import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GUARD_IMPORT_EXEMPT, isGuardPath } from "../../packages/mcp-rks/src/shared/guard-surface.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WALKED = ["packages/mcp-rks/bin", "packages/mcp-rks/src", "packages/hooks"];
const SOURCE_FILE = /\.(mjs|cjs|js|ts|mts|cts)$/;
const TEST_FILE = /\.(test|spec)\./;
const SKIP_DIRS = new Set(["node_modules", "__tests__"]);
// Static `from "x"` / `from 'x'`, side-effect `import "x"`, and dynamic `import("x")` / `import('x')`.
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\1/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(rel, out);
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

const pick = (value) =>
  typeof value === "string" ? value : value && typeof value === "object" ? value.import ?? value.default ?? null : null;

/** Repo-relative file a @routekit/* specifier resolves to through its package.json, or null. */
function resolveRoutekit(spec) {
  const m = /^@routekit\/([^/]+)(?:\/(.+))?$/.exec(spec);
  if (!m) return null;
  const pkgDir = path.join(ROOT, "packages", m[1]);
  const manifestPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const sub = m[2] ? `./${m[2]}` : ".";
  const exportsMap = manifest.exports;
  let target = null;
  if (typeof exportsMap === "string") {
    target = sub === "." ? exportsMap : null;
  } else if (exportsMap && typeof exportsMap === "object") {
    if (Object.prototype.hasOwnProperty.call(exportsMap, sub)) {
      target = pick(exportsMap[sub]);
    } else {
      for (const [key, value] of Object.entries(exportsMap)) {
        if (!key.includes("*")) continue;
        const [pre, post] = key.split("*");
        if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length) {
          const star = sub.slice(pre.length, sub.length - post.length);
          const mapped = pick(value);
          target = mapped ? mapped.split("*").join(star) : null;
          break;
        }
      }
    }
  } else if (sub === ".") {
    target = manifest.main ?? "index.js";
  }
  if (!target) return null;
  const file = path.join(pkgDir, target);
  return fs.existsSync(file) ? path.relative(ROOT, file).split(path.sep).join("/") : null;
}

/** Every import in the entries that is neither a guard nor exempt, or that cannot be resolved. */
function unlistedImports(entries) {
  const exempt = new Set(GUARD_IMPORT_EXEMPT.map((e) => e.specifier));
  const found = [];
  for (const { file, source } of entries) {
    for (const match of source.matchAll(IMPORT_RE)) {
      const spec = match[2];
      if (spec.startsWith("@routekit/")) {
        if (exempt.has(spec)) continue;
        const resolved = resolveRoutekit(spec);
        if (resolved === null) found.push({ file, spec, problem: "unresolved" });
        else if (!isGuardPath(resolved)) found.push({ file, spec, resolved, problem: "not_guard" });
      } else if (spec.startsWith(".")) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
        if (WALKED.some((dir) => resolved === dir || resolved.startsWith(`${dir}/`))) continue;
        if (exempt.has(resolved)) continue;
        if (resolved.startsWith("..") || !fs.existsSync(path.join(ROOT, resolved))) found.push({ file, spec, problem: "unresolved" });
        else if (!isGuardPath(resolved)) found.push({ file, spec, resolved, problem: "not_guard" });
      }
    }
  }
  return found;
}

describe("guard import surface", () => {
  it("every @routekit import and outward relative import from the server and the hooks is a guard or exempt", () => {
    const files = WALKED.flatMap((dir) => walk(dir));
    expect(files).toContain("packages/mcp-rks/src/server.mjs");
    expect(files).toContain("packages/mcp-rks/bin/plan-worker.mjs");
    const entries = files.map((file) => ({ file, source: fs.readFileSync(path.join(ROOT, file), "utf8") }));
    expect(unlistedImports(entries)).toEqual([]);
  });

  it("an unlisted import fails the walk in single quotes, double quotes and a dynamic import", () => {
    const source = [
      "import a from '@routekit/telemetry/no-such-module';",
      'import b from "../../telemetry/src/query.mjs";',
      'const c = await import("@routekit/telemetry/also-missing");',
      "const d = await import('../../telemetry/src/query.mjs');",
      "import e from '@routekit/rag';",
      `import f from "@routekit/telemetry";`,
      "import g from './inside.mjs';",
    ].join("\n");
    const found = unlistedImports([{ file: "packages/mcp-rks/src/__control__.mjs", source }]);
    expect(found.map((x) => [x.spec, x.problem])).toEqual([
      ["@routekit/telemetry/no-such-module", "unresolved"],
      ["../../telemetry/src/query.mjs", "not_guard"],
      ["@routekit/telemetry/also-missing", "unresolved"],
      ["../../telemetry/src/query.mjs", "not_guard"],
    ]);
  });

  it("test and spec files and __tests__ folders are not walked", () => {
    const files = WALKED.flatMap((dir) => walk(dir));
    expect(fs.existsSync(path.join(ROOT, "packages/mcp-rks/src/server/plan-ready.spec.mjs"))).toBe(true);
    expect(files).not.toContain("packages/mcp-rks/src/server/plan-ready.spec.mjs");
    expect(files.filter((f) => TEST_FILE.test(path.posix.basename(f)) || f.includes("/__tests__/"))).toEqual([]);
  });

  it("the telemetry export module and the process runner resolve to guards, not exemptions", () => {
    expect(resolveRoutekit("@routekit/telemetry/export")).toBe("packages/telemetry/src/export.mjs");
    expect(isGuardPath("packages/telemetry/src/export.mjs")).toBe(true);
    expect(GUARD_IMPORT_EXEMPT.map((e) => e.specifier)).not.toContain("@routekit/telemetry/export");
    const runner = "packages/mcp-rks/src/exec/command-runner.mjs";
    const source = fs.readFileSync(path.join(ROOT, runner), "utf8");
    const specs = [...source.matchAll(IMPORT_RE)].map((m) => m[2]).filter((s) => s.includes("spawn-managed"));
    expect(specs).toHaveLength(1);
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(runner), specs[0]));
    expect(resolved).toBe("scripts/lib/spawn-managed.mjs");
    expect(isGuardPath(resolved)).toBe(true);
  });

  it("the telemetry barrel and storage module resolve to guards, not exemptions", () => {
    expect(resolveRoutekit("@routekit/telemetry")).toBe("packages/telemetry/src/index.mjs");
    expect(resolveRoutekit("@routekit/telemetry/storage")).toBe("packages/telemetry/src/storage.mjs");
    expect(isGuardPath("packages/telemetry/src/index.mjs")).toBe(true);
    expect(isGuardPath("packages/telemetry/src/storage.mjs")).toBe(true);
    const exempt = GUARD_IMPORT_EXEMPT.map((e) => e.specifier);
    expect(exempt).not.toContain("@routekit/telemetry");
    expect(exempt).not.toContain("@routekit/telemetry/storage");
    // The walk over the server and the hooks passes with both specifiers in use.
    const files = WALKED.flatMap((dir) => walk(dir));
    const entries = files.map((file) => ({ file, source: fs.readFileSync(path.join(ROOT, file), "utf8") }));
    const found = unlistedImports(entries);
    expect(found.filter((x) => x.spec === "@routekit/telemetry" || x.spec === "@routekit/telemetry/storage")).toEqual([]);
    expect(found).toEqual([]);
  });

  it("the telemetry exemption takes TelemetryStorage from the storage subpath, never the barrel", () => {
    // Named bindings of `import { a, b as c } from "x"` and `const { a } = await import("x")`.
    const STATIC_NAMED = /\bimport\s*\{([^}]*)\}\s*from\s*(["'])([^"'\n]+)\2/g;
    const DYNAMIC_NAMED = /\{([^}]*)\}\s*=\s*await\s+import\(\s*(["'])([^"'\n]+)\2\s*\)/g;
    const importedNames = (list) =>
      list
        .split(",")
        .map((b) => b.trim().split(/\s+as\s+|\s*:\s*/)[0].trim())
        .filter(Boolean);
    const bindings = (source) =>
      [...source.matchAll(STATIC_NAMED), ...source.matchAll(DYNAMIC_NAMED)].map((m) => ({ names: importedNames(m[1]), spec: m[3] }));
    const scan = (dirs) =>
      dirs.flatMap((dir) => walk(dir)).flatMap((file) =>
        bindings(fs.readFileSync(path.join(ROOT, file), "utf8"))
          .filter((b) => b.names.includes("TelemetryStorage"))
          .map((b) => ({ file, spec: b.spec })),
      );
    const src = scan(["packages/mcp-rks/src"]);
    expect(src.filter((b) => b.spec === "@routekit/telemetry/storage").length).toBeGreaterThan(0);
    const barrel = scan(["packages/mcp-rks/src", "packages/mcp-rks/bin"]).filter((b) => b.spec === "@routekit/telemetry");
    expect(barrel).toEqual([]);
    // Positive control for the matcher: ensureTelemetryStorage from the barrel is not a TelemetryStorage binding.
    expect(bindings(`import { ensureTelemetryStorage } from "@routekit/telemetry";`)[0].names).toEqual(["ensureTelemetryStorage"]);
    expect(bindings(`import { TelemetryStorage as TS } from '@routekit/telemetry';`)[0].names).toEqual(["TelemetryStorage"]);
  });
});
