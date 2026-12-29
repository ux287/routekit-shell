/**
 * Real git, so the exclude rules are checked on what reaches a mirror. The mirror is a local bare
 * repository. GIT_ALLOW_PROTOCOL=file blocks every network remote, HOME and git config are
 * isolated, and the secret scanner is a local stub that records the files it was given.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import yaml from "js-yaml";
import { makeTempDir } from "../helpers/tmp.mjs";
import { publish } from "../../packages/mcp-rks/src/server/publish.mjs";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

const savedEnv = { ...process.env };
let base;
let root;
let bare;
let scanLog;

function restoreEnv() {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
}

function git(cwd, args, input) {
  const r = spawnSync("git", args, {
    cwd, input, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, timeout: 30_000,
  });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

function write(rel, content = `content of ${rel}\n`) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

/** Commit the fixture files with one profile whose mirror is the local bare repository. */
function commitFixture(profile, files) {
  for (const f of files) write(f);
  const config = {
    profiles: { mirror: { description: "fixture", ...profile } },
    remotes: { "local-mirror": { url: bare, profile: "mirror", branch: "main" } },
  };
  write(".routekit/publish-profiles.yaml", JSON.stringify(config));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "fixture"]);
}

const run = (extra = {}) => publish(root, { remote: "local-mirror", profile: "mirror", ...extra });
const mirrorRefs = () => git(bare, ["for-each-ref"]).trim();
const mirrorFiles = () =>
  git(bare, ["ls-tree", "-r", "-z", "--name-only", "main"]).split("\0").filter(Boolean).sort();
const scannedFiles = () =>
  fs.readFileSync(scanLog, "utf-8").split("\n").filter(Boolean).map((f) => f.replace(/^\.\//, "")).sort();

/** Publish once and report what the scan and the mirror got. Each test compares the whole result. */
async function publishShape(profile, files) {
  commitFixture(profile, files);
  const result = await run();
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, scanned: scannedFiles(), mirror: mirrorFiles() };
}

function archiveFiles(pathspecs) {
  const tar = spawnSync("git", ["archive", "--format=tar", "HEAD", ...pathspecs], {
    cwd: root, encoding: "buffer", timeout: 30_000,
  });
  if (tar.error || tar.status !== 0) return { failed: String(tar.stderr || tar.error) };
  const list = spawnSync("tar", ["-tf", "-"], { input: tar.stdout, encoding: "utf-8", timeout: 30_000 });
  return { files: list.stdout.split("\n").filter((f) => f && !f.endsWith("/")).sort() };
}

beforeEach(() => {
  base = makeTempDir("publish-real-git");
  root = path.join(base, "project");
  bare = path.join(base, "mirror.git");
  scanLog = path.join(base, "scanned.txt");
  const home = path.join(base, "home");
  for (const d of [root, home]) fs.mkdirSync(d, { recursive: true });
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: base,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@test.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@test.invalid",
  });
  git(base, ["init", "-q", "--bare", bare]);
  git(root, ["init", "-q"]);
  const stub = path.join(root, ".git", "rks-tools", "gitleaks", "gitleaks");
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, `#!/bin/sh\nfind . ! -type d > '${scanLog}'\nexit 0\n`, { mode: 0o755 });
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("git archive path behavior", () => {
  it("expands an unresolved glob, across folders and including excluded files", () => {
    commitFixture({}, ["scripts/private.mjs", "scripts/public.mjs", "scripts/sub/deep.mjs", "notes/a.md"]);
    const control = archiveFiles(["scripts/"]);
    const globbed = archiveFiles(["scripts/**"]);
    expect(control.files).toEqual(["scripts/private.mjs", "scripts/public.mjs", "scripts/sub/deep.mjs"]);
    expect(globbed).toEqual(control);
  });

  it("exports every tracked file when it gets no paths", () => {
    commitFixture({}, ["notes/private.md", "src/a.mjs"]);
    expect(archiveFiles([]).files).toEqual([".routekit/publish-profiles.yaml", "notes/private.md", "src/a.mjs"]);
  });

  it("publish.mjs no longer says git archive ignores globs", () => {
    const src = fs.readFileSync(new URL("../../packages/mcp-rks/src/server/publish.mjs", import.meta.url), "utf8");
    expect(src).toContain("export function generateIncludeArgs(");
    expect(src).not.toMatch(/NOT expanded[\s*]+by git archive/);
    expect(src).not.toContain("it would silently match nothing");
  });
});

describe("excluded files never reach the mirror", () => {
  it("a glob include publishes exactly its files and returns the usual result", async () => {
    commitFixture(
      { include: ["scripts/**", "README.md"], exclude: ["scripts/private.mjs", "**/*.bak"] },
      ["README.md", "scripts/private.mjs", "scripts/old.bak", "scripts/public.mjs", "notes/private.md"],
    );
    const result = await run();
    expect(result).toEqual({
      ok: true,
      remote: "local-mirror",
      branch: "main",
      profile: "mirror",
      excludePatterns: ["scripts/private.mjs", "**/*.bak"],
      includePatterns: ["scripts/**", "README.md"],
      message: 'Published to local-mirror/main using profile "mirror"',
    });
    expect(mirrorFiles()).toEqual(["README.md", "scripts/public.mjs"]);
  });

  it("a literal folder include drops excluded files, also non-ASCII names and links, before the scan", async () => {
    write("scripts/public.mjs");
    fs.symlinkSync("public.mjs", path.join(root, "scripts", "link.bak"));
    commitFixture(
      { include: ["scripts/"], exclude: ["scripts/private.mjs", "**/*.bak"] },
      ["scripts/private.mjs", "scripts/sub/gehéim.bak", "notes/private.md"],
    );
    const result = await run();
    expect(result.ok).toBe(true);
    expect(mirrorFiles()).toEqual(["scripts/public.mjs"]);
    expect(scannedFiles()).toEqual(["scripts/public.mjs"]);
  });

  it("an exclude-only profile drops excluded files", async () => {
    commitFixture({ exclude: ["notes/private.**", ".routekit/**"] }, ["README.md", "notes/private.a.md", "notes/b.md"]);
    const result = await run();
    expect(result.ok).toBe(true);
    expect(mirrorFiles()).toEqual(["README.md", "notes/b.md"]);
  });

  it("a transform cannot rename an excluded file past its rule", async () => {
    commitFixture(
      {
        include: ["notes/"],
        exclude: ["notes/canon.secret.md"],
        transforms: [{ match: "notes/canon.**", rename: "public/{rest}" }],
      },
      ["notes/canon.secret.md", "notes/canon.open.md"],
    );
    const result = await run();
    expect(result.ok).toBe(true);
    expect(mirrorFiles()).toEqual(["public/open.md"]);
  });
});

describe("folder-form excludes drop everything below the folder", () => {
  const EXCLUDE = [".rks/", "notes", "packages/secret", ".routekit/"];
  const FILES = [
    ".rks/state.json", ".rks/deep/x.json", "notes/a.md", "notes/sub/b.md", "notes-public/a.md",
    "packages/secret/a.mjs", "packages/secret/sub/b.mjs", "packages/secretly/c.mjs", "src/notes/d.mjs",
  ];
  const KEPT = ["notes-public/a.md", "packages/secretly/c.mjs", "src/notes/d.mjs"];

  const WANT = { ok: true, scanned: KEPT, mirror: KEPT };

  it("for a glob include", async () => {
    const include = [".rks/**", "notes/**", "notes-public/**", "packages/**", "src/**"];
    expect(await publishShape({ include, exclude: EXCLUDE }, FILES)).toEqual(WANT);
  });

  it("for a literal folder include", async () => {
    const include = [".rks/", "notes/", "notes-public/", "packages/", "src/"];
    expect(await publishShape({ include, exclude: EXCLUDE }, FILES)).toEqual(WANT);
  });

  it("for an exclude-only profile", async () => {
    expect(await publishShape({ exclude: EXCLUDE }, FILES)).toEqual(WANT);
  });
});

describe("a * exclude that ends in / drops everything below the folders it names", () => {
  const EXCLUDE = ["packages/*/private/", ".routekit/"];
  const FILES = [
    "packages/a/private/x.mjs", "packages/a/private/sub/y.mjs", "packages/a/private-docs/x.mjs",
    "packages/a/b/private/z.mjs", "packages/b/src.mjs",
  ];
  const KEPT = ["packages/a/b/private/z.mjs", "packages/a/private-docs/x.mjs", "packages/b/src.mjs"];
  const WANT = { ok: true, scanned: KEPT, mirror: KEPT };

  it("with a * rule, for a glob include", async () => {
    expect(await publishShape({ include: ["packages/**"], exclude: EXCLUDE }, FILES)).toEqual(WANT);
  });

  it("with a * rule, for a literal folder include", async () => {
    expect(await publishShape({ include: ["packages/"], exclude: EXCLUDE }, FILES)).toEqual(WANT);
  });

  it("with a * rule, for an exclude-only profile", async () => {
    expect(await publishShape({ exclude: EXCLUDE }, FILES)).toEqual(WANT);
  });

  it("with **/ also meaning no folder", async () => {
    const seen = await publishShape(
      { exclude: ["**/private/", "notes/**/", ".routekit/"] },
      [
        "private/a.md", "private/sub/b.md", "src/private/c.md", "src/x/private/d.md",
        "notes/a.md", "notes/sub/b.md", "notes-public/a.md", "src/private-docs/e.md",
      ],
    );
    const kept = ["notes-public/a.md", "src/private-docs/e.md"];
    expect(seen).toEqual({ ok: true, scanned: kept, mirror: kept });
  });

  it("but a * rule with no / at the end matches as before", async () => {
    const seen = await publishShape(
      { exclude: ["packages/*/private", ".routekit/"] },
      ["packages/a/private/x.mjs", "packages/b/private", "packages/b/src.mjs"],
    );
    const kept = ["packages/a/private/x.mjs", "packages/b/src.mjs"];
    expect(seen).toEqual({ ok: true, scanned: kept, mirror: kept });
  });
});

// macOS and Windows may change or refuse these file names, so each test says why it is skipped there.
describe("unusual file names on Linux", () => {
  const onLinux = process.platform === "linux";

  it("a name with a line break is dropped by ** and by a folder rule", async (ctx) => {
    if (!onLinux) ctx.skip("a line break in a file name is only checked on Linux");
    commitFixture(
      { exclude: ["notes/**", "private/", ".routekit/"] },
      ["notes/a\nb.md", "private/c\nd.md", "keep/e\nf.md"],
    );
    const result = await run();
    expect(result.error).toBeUndefined();
    expect(mirrorFiles()).toEqual(["keep/e\nf.md"]);
  });

  it("a rule with an accent drops the file in either Unicode form", async (ctx) => {
    if (!onLinux) ctx.skip("macOS treats both Unicode forms as one file name");
    const nfc = "café".normalize("NFC");
    const nfd = nfc.normalize("NFD");
    const files = [nfc, nfd].flatMap((name) => [`docs/${name}.md`, `${name}/a.md`]);
    const seen = [];
    for (const name of [nfc, nfd]) {
      commitFixture({ exclude: [`docs/${name}.md`, `${name}/`, ".routekit/"] }, [...files, "docs/cafe.md"]);
      const result = await run();
      seen.push([result.ok, mirrorFiles()]);
    }
    const want = [true, ["docs/cafe.md"]];
    expect(seen).toEqual([want, want]);
  });

  it("a backslash in a root file name is not a folder separator", async (ctx) => {
    if (!onLinux) ctx.skip("a backslash in a file name is only checked on Linux");
    commitFixture(
      { exclude: ["notes/**", "notes/", ".routekit/"] },
      ["notes/a.md", "notes\\a.md", "keep.md"],
    );
    const result = await run();
    expect(result.error).toBeUndefined();
    expect(mirrorFiles()).toEqual(["keep.md", "notes\\a.md"]);
  });
});

describe("an exclude that starts with !", () => {
  it("never puts README.md back with the template app-only excludes, in either order", async () => {
    const template = new URL("../../templates/generic/.routekit/publish-profiles.yaml", import.meta.url);
    const { exclude } = yaml.load(fs.readFileSync(template, "utf8")).profiles["app-only"];
    expect(exclude).toEqual(expect.arrayContaining(["*.md", "!README.md", ".rks/", "notes/"]));
    const files = [
      "README.md", "CLAUDE.md", "guide.md", ".rks/state.json", "notes/a.md", "projects/p.json",
      "docs/deep.md", "src/a.mjs",
    ];
    const seen = [];
    for (const order of [exclude, [...exclude].reverse()]) {
      commitFixture({ exclude: order }, files);
      const result = await run();
      seen.push([result.ok, mirrorFiles()]);
    }
    const want = [true, ["docs/deep.md", "src/a.mjs"]];
    expect(seen).toEqual([want, want]);
  });
});

describe("refusals push nothing", () => {
  it("a failed ls-tree stops the publish although git archive still works", async () => {
    commitFixture({ include: ["scripts/**"], exclude: ["scripts/private.mjs"] }, ["scripts/private.mjs", "scripts/a.mjs"]);
    const realGit = process.env.PATH.split(path.delimiter).map((d) => path.join(d, "git")).find((p) => fs.existsSync(p));
    const bin = path.join(base, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = ls-tree ]; then echo shim-marker >&2; exit 128; fi\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    const archived = archiveFiles(["scripts/a.mjs"]);
    const result = await run();
    expect(archived.files).toEqual(["scripts/a.mjs"]);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("head_files_unlisted");
    expect(result.error).toContain("shim-marker");
    expect(mirrorRefs()).toBe("");
  });

  it("includes that match nothing push nothing, not the whole repo", async () => {
    commitFixture({ include: ["missing/**"] }, ["notes/private.md"]);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("nothing_to_publish");
    expect(mirrorRefs()).toBe("");
  });

  it("a literal folder whose files are all excluded pushes nothing", async () => {
    commitFixture({ include: ["scripts/"], exclude: ["scripts/**"] }, ["scripts/private.mjs", "README.md"]);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(mirrorRefs()).toBe("");
  });
});

describe("a file list over 1 MB", () => {
  it("is read in full, so the excludes are enforced and the publish succeeds", async () => {
    commitFixture({ include: ["scripts/**"], exclude: ["scripts/private.mjs"] }, ["scripts/private.mjs", "scripts/a.mjs"]);
    const blob = git(root, ["hash-object", "-w", "--stdin"], "x\n").trim();
    const lines = Array.from({ length: 9000 }, (_, i) => `100644 ${blob}\tbulk/${"n".repeat(140)}${i}.txt\n`);
    git(root, ["update-index", "--index-info"], lines.join(""));
    git(root, ["commit", "-q", "-m", "bulk"]);
    const listing = git(root, ["ls-tree", "-r", "HEAD", "--name-only"]);
    const result = await run();
    expect(listing.length).toBeGreaterThan(1024 * 1024);
    expect(result.ok).toBe(true);
    expect(mirrorFiles()).toEqual(["scripts/a.mjs"]);
  });
});
