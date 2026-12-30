/**
 * backlog.fix.rag-config-loader-root-fallback — repo-root resolution.
 *
 * The defect was DORMANT: findRepoRoot's last stage was
 *   return path.resolve(startDir, "../../../..")
 * — four upward hops from a three-deep module, landing on the repository's PARENT. In this
 * workspace the marker walk succeeds at hop 3 (root package.json declares "workspaces"), so
 * the fallback is never reached and an in-repo test proves nothing.
 *
 * So every fallback-path case here ARMS the defect: it drives resolution from a synthetic
 * fixture tree where no ancestor within the 10-hop bound carries a matching marker. QA ruled
 * for THROW (option b) over a corrected hop count, so those cases assert an explicit error.
 *
 * Run:
 *   npx vitest run --config vitest.config.unit.mjs \
 *     tests/unit/rag-config-loader-repo-root.test.mjs tests/unit/rag-tools.test.mjs
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const LOADER_SRC = path.join(REPO_ROOT, "packages", "rag", "src", "rag-config-loader.mjs");
const REAL_LOADER_DIR = path.dirname(LOADER_SRC);

/** macOS os.tmpdir() is a /var symlink into /private/var; path.resolve does not follow it. */
const real = (p) => fs.realpathSync(p);

const tempDirs = [];
function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rag-root-"));
  tempDirs.push(dir);
  return real(dir);
}

/**
 * Build a fixture tree and copy the loader into it, so the copied module's own __dirname is
 * the fixture directory and module-load-time resolution runs for real.
 * @returns {{root: string, moduleDir: string, modulePath: string}}
 */
function makeFixture(relSegments, { consumerPackageJson = null } = {}) {
  const root = makeTempRoot();
  const moduleDir = path.join(root, ...relSegments);
  fs.mkdirSync(moduleDir, { recursive: true });

  if (consumerPackageJson) {
    fs.writeFileSync(
      path.join(root, consumerPackageJson.dir, "package.json"),
      JSON.stringify(consumerPackageJson.contents, null, 2),
    );
  }

  const modulePath = path.join(moduleDir, "rag-config-loader.mjs");
  // The loader statically imports only node builtins, so it loads standalone.
  fs.copyFileSync(LOADER_SRC, modulePath);
  return { root, moduleDir, modulePath };
}

let savedRepoRootEnv;

beforeEach(() => {
  savedRepoRootEnv = process.env.ROUTEKIT_REPO_ROOT;
});

afterEach(() => {
  if (savedRepoRootEnv === undefined) delete process.env.ROUTEKIT_REPO_ROOT;
  else process.env.ROUTEKIT_REPO_ROOT = savedRepoRootEnv;

  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* best-effort */ }
  }
});

/** Every walk/throw case MUST prove the env short-circuit is genuinely disarmed. */
function disarmEnv() {
  delete process.env.ROUTEKIT_REPO_ROOT;
  expect(process.env.ROUTEKIT_REPO_ROOT).toBeUndefined();
}

describe("findRepoRoot — the dormant fixed-depth fallback is gone", () => {
  it("ARMS THE DEFECT: a no-marker three-deep fixture throws instead of returning the tree's parent", async () => {
    disarmEnv();
    const { root, moduleDir, modulePath } = makeFixture(["pkgroot", "rag", "src"]);

    // Lazy resolution: the copied module imports cleanly and the FIRST RAG call rejects,
    // so a marker-less layout no longer stops importers from loading.
    const copy = await import(pathToFileURL(modulePath).href);
    await expect(copy.getRagPathsFor(root)).rejects.toThrow(
      /Could not locate the repository root/,
    );

    // And the old behaviour is specifically excluded: four hops from <root>/pkgroot/rag/src
    // is <root>'s PARENT (os.tmpdir()). Under the old code this test fails by returning it.
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);
    let returned = null;
    try {
      returned = findRepoRoot(moduleDir);
    } catch { /* expected */ }
    expect(returned).toBeNull();
    expect(returned).not.toBe(real(path.dirname(root)));
    expect(returned).not.toBe(root);
  });

  it("OSS-DISTRIBUTION LAYOUT: a node_modules/@routekit/rag/src shape at a different depth throws", async () => {
    disarmEnv();
    const { root, moduleDir } = makeFixture(
      ["consumer-app", "node_modules", "@routekit", "rag", "src"],
      {
        // A real package.json that is NOT a routekit-shell root — the walk must reject it.
        consumerPackageJson: {
          dir: "consumer-app",
          contents: { name: "some-consumer-app", version: "1.0.0", private: true },
        },
      },
    );

    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);
    expect(() => findRepoRoot(moduleDir)).toThrow(/Could not locate the repository root/);

    // Depth-independence: none of the plausible-looking ancestors may be returned.
    for (const candidate of [
      path.join(root, "consumer-app"),
      path.join(root, "consumer-app", "node_modules"),
      path.join(root, "consumer-app", "node_modules", "@routekit"),
      root,
    ]) {
      let returned = null;
      try {
        returned = findRepoRoot(moduleDir);
      } catch { /* expected */ }
      expect(returned).not.toBe(candidate);
    }
  });

  it("HAPPY-PATH INVARIANCE: resolving from the real packages/rag/src still returns the repo root", async () => {
    disarmEnv();
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);

    const resolved = real(findRepoRoot(REAL_LOADER_DIR));
    expect(resolved).toBe(real(REPO_ROOT));

    // ...and it really was the marker walk that found it.
    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(resolved, "package.json"), "utf8"),
    );
    expect(Boolean(rootPkg.workspaces) || String(rootPkg.name).startsWith("routekit-shell")).toBe(
      true,
    );
  });

  it("ERROR MESSAGE CONTRACT: names the start dir, the markers, and the ROUTEKIT_REPO_ROOT remedy", async () => {
    disarmEnv();
    const { moduleDir } = makeFixture(["pkgroot", "rag", "src"]);
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);

    let message = "";
    try {
      findRepoRoot(moduleDir);
    } catch (e) {
      message = e.message;
    }

    expect(message).toContain(moduleDir);
    expect(message).toContain("workspaces");
    expect(message).toContain("routekit-shell");
    expect(message).toContain("ROUTEKIT_REPO_ROOT");
  });
});

describe("findRepoRoot — ROUTEKIT_REPO_ROOT escape hatch (contrasting pair)", () => {
  it("SET: returns a valid override unchanged, with no walk and no throw, even at a no-marker fixture", async () => {
    const { moduleDir } = makeFixture(["pkgroot", "rag", "src"]);
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);

    // A separate fixture root that passes override validation: it contains
    // packages/cli/src/rag/config.mjs. The start dir has no marker, so the returned value
    // can only have come from the override, never from the walk.
    const overrideRoot = makeTempRoot();
    const cliConfigDir = path.join(overrideRoot, "packages", "cli", "src", "rag");
    fs.mkdirSync(cliConfigDir, { recursive: true });
    fs.writeFileSync(path.join(cliConfigDir, "config.mjs"), "export {};\n");
    process.env.ROUTEKIT_REPO_ROOT = overrideRoot;

    expect(findRepoRoot(moduleDir)).toBe(overrideRoot);
  });

  it("UNSET: the very same fixture throws — proving the short-circuit was the cause", async () => {
    const { moduleDir } = makeFixture(["pkgroot", "rag", "src"]);
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);

    disarmEnv();
    expect(() => findRepoRoot(moduleDir)).toThrow(/Could not locate the repository root/);
  });

  it("MODULE-CACHE CORRECTNESS: two consecutive cases on unique module paths differ in outcome", async () => {
    // Case A — env set: the copied module imports cleanly.
    const a = makeFixture(["pkgroot", "rag", "src"]);
    process.env.ROUTEKIT_REPO_ROOT = REPO_ROOT;
    const modA = await import(pathToFileURL(a.modulePath).href);
    expect(typeof modA.getRagPathsFor).toBe("function");

    // Case B — env unset, a DIFFERENT temp path (distinct file URL => distinct ESM module,
    // so any repoRoot memoized by case A's module cannot leak in).
    const b = makeFixture(["pkgroot", "rag", "src"]);
    expect(b.modulePath).not.toBe(a.modulePath);
    disarmEnv();
    const modB = await import(pathToFileURL(b.modulePath).href);
    await expect(modB.getRagPathsFor(REPO_ROOT)).rejects.toThrow(
      /Could not locate the repository root/,
    );
  });
});

describe("findRepoRoot — ROUTEKIT_REPO_ROOT override validation", () => {
  // Cannot exist and cannot appear in any fixture start dir, so finding this exact value in a
  // message proves it is the override error, not the walk error.
  const INVALID = path.join(os.tmpdir(), "definitely-not-a-real-repo-root-sentinel");

  function messageOf(fn) {
    try {
      fn();
    } catch (e) {
      return e.message;
    }
    return null;
  }

  async function rejectionMessageOf(promise) {
    try {
      await promise;
    } catch (e) {
      return e.message;
    }
    return null;
  }

  it("INVALID OVERRIDE: throws naming ROUTEKIT_REPO_ROOT and quoting the exact value set", async () => {
    const { moduleDir } = makeFixture(["pkgroot", "rag", "src"]);
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);
    process.env.ROUTEKIT_REPO_ROOT = INVALID;

    expect(() => findRepoRoot(moduleDir)).toThrow(Error);
    const message = messageOf(() => findRepoRoot(moduleDir));
    expect(message).toContain("ROUTEKIT_REPO_ROOT");
    expect(message).toContain(INVALID);
  });

  it("INVALID OVERRIDE MESSAGE: names the missing packages/cli/src/rag/config.mjs and the correct-or-unset remedy", async () => {
    const { moduleDir } = makeFixture(["pkgroot", "rag", "src"]);
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);
    process.env.ROUTEKIT_REPO_ROOT = INVALID;

    const message = messageOf(() => findRepoRoot(moduleDir));
    expect(message).toContain("packages/cli/src/rag/config.mjs");
    expect(message).toContain("unset");
  });

  it("NO SILENT FALLBACK: an invalid override throws even when startDir is inside the real repo", async () => {
    const { findRepoRoot } = await import(pathToFileURL(LOADER_SRC).href);
    process.env.ROUTEKIT_REPO_ROOT = INVALID;

    let returned = null;
    let message = null;
    try {
      returned = findRepoRoot(REAL_LOADER_DIR);
    } catch (e) {
      message = e.message;
    }
    expect(returned).toBeNull();
    expect(returned).not.toBe(REPO_ROOT);
    expect(message).toContain(INVALID);
  });

  it("FIRST USE: a fresh copy imports cleanly with an invalid override and getRagPathsFor and getRagConfigFor reject with the override error", async () => {
    const { modulePath } = makeFixture(["pkgroot", "rag", "src"]);
    // Set BEFORE the import: a fresh file URL is a fresh ESM module, so the cached
    // LOADER_SRC module (already resolved by earlier tests) cannot mask the result.
    process.env.ROUTEKIT_REPO_ROOT = INVALID;

    const importing = import(pathToFileURL(modulePath).href);
    await expect(importing).resolves.toBeDefined();
    const mod = await importing;

    for (const message of [
      await rejectionMessageOf(mod.getRagPathsFor(REPO_ROOT)),
      await rejectionMessageOf(mod.getRagConfigFor(REPO_ROOT)),
    ]) {
      expect(message).toContain("ROUTEKIT_REPO_ROOT");
      expect(message).toContain(INVALID);
      expect(message).not.toMatch(/Could not locate the repository root/);
    }
  });

  it("NO MEMOIZED FAILURE: a repeat getRagPathsFor call on the same copy rejects again with the override error", async () => {
    const { modulePath } = makeFixture(["pkgroot", "rag", "src"]);
    process.env.ROUTEKIT_REPO_ROOT = INVALID;
    const { getRagPathsFor } = await import(pathToFileURL(modulePath).href);

    const first = await rejectionMessageOf(getRagPathsFor(REPO_ROOT));
    expect(first).toContain(INVALID);

    const second = await rejectionMessageOf(getRagPathsFor(REPO_ROOT));
    expect(second).toContain("ROUTEKIT_REPO_ROOT");
    expect(second).toContain(INVALID);
  });
});

describe("rag-config-loader — lazy repo-root resolution in both branches", () => {
  /** A valid override root whose config.mjs reports a sentinel, so the root used is observable. */
  function makeSentinelRoot(sentinel) {
    const root = makeTempRoot();
    const dir = path.join(root, "packages", "cli", "src", "rag");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "config.mjs"),
      `export function getRagPaths(p) { return { sentinel: ${JSON.stringify(sentinel)}, projectRoot: p }; }\n` +
        `export function getRagConfig(p) { return { config: { sentinel: ${JSON.stringify(sentinel)} }, configPath: null }; }\n`,
    );
    return root;
  }

  async function rejectionOf(promise) {
    try {
      await promise;
    } catch (e) {
      return e.message;
    }
    return null;
  }

  it("UNSET IMPORT RESOLVES: a no-marker copy imports cleanly with ROUTEKIT_REPO_ROOT unset, and getRagPathsFor and getRagConfigFor reject with the walk error", async () => {
    disarmEnv();
    const { modulePath } = makeFixture(["pkgroot", "rag", "src"]);
    const importing = import(pathToFileURL(modulePath).href);
    await expect(importing).resolves.toBeDefined();
    const mod = await importing;

    for (const message of [
      await rejectionOf(mod.getRagPathsFor(REPO_ROOT)),
      await rejectionOf(mod.getRagConfigFor(REPO_ROOT)),
    ]) {
      expect(message).toMatch(/Could not locate the repository root/);
    }
  });

  it("UNSET NO MEMOIZED FAILURE: a repeat getRagPathsFor call on the same no-marker copy rejects again with the walk error", async () => {
    disarmEnv();
    const { modulePath } = makeFixture(["pkgroot", "rag", "src"]);
    const { getRagPathsFor } = await import(pathToFileURL(modulePath).href);

    expect(await rejectionOf(getRagPathsFor(REPO_ROOT))).toMatch(/Could not locate the repository root/);
    expect(await rejectionOf(getRagPathsFor(REPO_ROOT))).toMatch(/Could not locate the repository root/);
  });

  it("READ AT FIRST USE: ROUTEKIT_REPO_ROOT unset at import and set before the first call is honoured", async () => {
    disarmEnv();
    const { modulePath } = makeFixture(["pkgroot", "rag", "src"]);
    const mod = await import(pathToFileURL(modulePath).href);

    const rootA = makeSentinelRoot("A");
    process.env.ROUTEKIT_REPO_ROOT = rootA;
    const paths = await mod.getRagPathsFor(REPO_ROOT);
    expect(paths.sentinel).toBe("A");
  });

  it("MEMOIZED SUCCESS: a later change to ROUTEKIT_REPO_ROOT does not change a resolved root", async () => {
    disarmEnv();
    const { modulePath } = makeFixture(["pkgroot", "rag", "src"]);
    const mod = await import(pathToFileURL(modulePath).href);

    process.env.ROUTEKIT_REPO_ROOT = makeSentinelRoot("A");
    expect((await mod.getRagPathsFor(REPO_ROOT)).sentinel).toBe("A");

    process.env.ROUTEKIT_REPO_ROOT = makeSentinelRoot("B");
    expect((await mod.getRagPathsFor(REPO_ROOT)).sentinel).toBe("A");
    expect((await mod.getRagConfigFor(REPO_ROOT)).config.sentinel).toBe("A");
  });

  it("NO MODULE-LEVEL RESOLUTION: no top-level statement in the loader calls findRepoRoot", () => {
    const src = fs.readFileSync(LOADER_SRC, "utf8");
    const withoutComments = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    // A top-level statement starts at column 0; function bodies are indented.
    const topLevelCalls = withoutComments
      .split("\n")
      .filter((l) => /^\S/.test(l) && l.includes("findRepoRoot(") && !/^export function findRepoRoot\(/.test(l));
    expect(topLevelCalls).toEqual([]);
  });

  it("DOC COMMENTS: the loader no longer claims repoRoot is frozen at module load or that a no-marker layout rejects the import", () => {
    const src = fs.readFileSync(LOADER_SRC, "utf8");
    expect(src).not.toContain("is frozen at module load");
    expect(src).not.toContain("still rejects the import");
    expect(src).not.toContain("eager upward walk at module load");
  });
});

describe("rag-config-loader — source and export-surface contracts", () => {
  it("STAGE 1 DOC COMMENT: no longer describes the override as returned verbatim before any filesystem work", () => {
    const src = fs.readFileSync(LOADER_SRC, "utf8");
    expect(src).not.toContain("returned VERBATIM, before any filesystem work");
  });

  it("NO UNVALIDATED FIXED DEPTH REMAINS in the source", () => {
    const src = fs.readFileSync(LOADER_SRC, "utf8");

    // The four-hop literal must be gone from executable code. It survives only inside the
    // explanatory comment, so strip comments before asserting.
    const withoutComments = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    expect(withoutComments).not.toContain("../../../..");
    expect(withoutComments).not.toContain("../../..");
  });

  it("EXPORT SURFACE: getRagPathsFor and getRagConfigFor unchanged, findRepoRoot added", async () => {
    process.env.ROUTEKIT_REPO_ROOT = REPO_ROOT;
    const mod = await import(pathToFileURL(LOADER_SRC).href);

    expect(typeof mod.getRagPathsFor).toBe("function");
    expect(typeof mod.getRagConfigFor).toBe("function");
    expect(typeof mod.findRepoRoot).toBe("function");
    expect(mod.findRepoRoot.length).toBe(1); // takes startDir
  });

  it("BARREL UNCHANGED: findRepoRoot is not exported from packages/rag/src/index.mjs", () => {
    const barrel = fs.readFileSync(
      path.join(REPO_ROOT, "packages", "rag", "src", "index.mjs"),
      "utf8",
    );
    expect(barrel).not.toContain("findRepoRoot");
    expect(barrel).not.toContain("rag-config-loader");
  });

  it("BLAST RADIUS: all four consumers still import the same bindings from ./rag-config-loader.mjs", () => {
    const ragSrc = path.join(REPO_ROOT, "packages", "rag", "src");
    const expected = {
      "embed.mjs": ["getRagPathsFor"],
      "query.mjs": ["getRagPathsFor"],
      "tools.mjs": ["getRagPathsFor"],
      "init.mjs": ["getRagConfigFor", "getRagPathsFor"],
    };

    for (const [file, bindings] of Object.entries(expected)) {
      const src = fs.readFileSync(path.join(ragSrc, file), "utf8");
      const importLine = src
        .split("\n")
        .find((l) => l.includes("rag-config-loader.mjs") && l.includes("import"));
      expect(importLine, `${file} must import from ./rag-config-loader.mjs`).toBeTruthy();
      expect(importLine).toMatch(/["']\.\/rag-config-loader\.mjs["']/);
      for (const binding of bindings) {
        expect(importLine, `${file} must still bind ${binding}`).toContain(binding);
      }
    }
  });
});

describe("rag-config-loader — live-path invariance", () => {
  it("LIVE PATH: getRagPathsFor derives paths that all stay under the repo root", async () => {
    process.env.ROUTEKIT_REPO_ROOT = REPO_ROOT;
    const { getRagPathsFor } = await import(pathToFileURL(LOADER_SRC).href);

    const paths = await getRagPathsFor(REPO_ROOT);

    for (const key of ["unified", "notes", "code", "kg"]) {
      expect(paths, `missing ${key}`).toHaveProperty(key);
      const resolved = path.resolve(String(paths[key]));
      const rel = path.relative(real(REPO_ROOT), real(path.dirname(resolved)));
      // Derivation only — never escapes above the repo root.
      expect(rel.startsWith(".."), `${key} escaped the repo root: ${resolved}`).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
    }
  });
});
