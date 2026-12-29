import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { syncHooks, checkDrift, checkOrphans, listFilesRecursive, isOffRailActive, syncAll, pruneExtraFiles } from "../../scripts/sync-hooks.mjs";
import { isOffRailSession, offRailSyncCheckProblems } from "../helpers/off-rail-deployed-hooks.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/sync-hooks.mjs");

function tmpDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), `rks-synchooks-${prefix}-`));
}

function write(p, content = "stub") {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content, "utf8");
}

function buildSrc(dir) {
  write(path.join(dir, "write", "enforce-plan-scope.mjs"), "// enforce-plan-scope");
  write(path.join(dir, "read", "monitor-context.mjs"), "// monitor-context");
  write(path.join(dir, "system", "guardrails-gate.mjs"), "// guardrails-gate");
}

describe("syncHooks()", () => {
  let src, dest;

  beforeEach(() => {
    src = tmpDir("src");
    dest = tmpDir("dest");
    buildSrc(src);
  });

  afterEach(() => {
    rmSync(src, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  });

  it("copies all files from src to dest", () => {
    syncHooks(src, dest);
    expect(existsSync(path.join(dest, "write", "enforce-plan-scope.mjs"))).toBe(true);
    expect(existsSync(path.join(dest, "read", "monitor-context.mjs"))).toBe(true);
    expect(existsSync(path.join(dest, "system", "guardrails-gate.mjs"))).toBe(true);
  });

  it("exact content match after sync", () => {
    syncHooks(src, dest);
    expect(readFileSync(path.join(dest, "write", "enforce-plan-scope.mjs"), "utf8")).toBe("// enforce-plan-scope");
  });

  it("returns list of all synced files", () => {
    const files = syncHooks(src, dest);
    expect(Array.isArray(files)).toBe(true);
    expect(files.length).toBe(3);
    expect(files).toContain(path.join("write", "enforce-plan-scope.mjs"));
    expect(files).toContain(path.join("read", "monitor-context.mjs"));
  });

  it("is idempotent: running twice produces same content", () => {
    syncHooks(src, dest);
    const content1 = readFileSync(path.join(dest, "write", "enforce-plan-scope.mjs"), "utf8");
    syncHooks(src, dest);
    const content2 = readFileSync(path.join(dest, "write", "enforce-plan-scope.mjs"), "utf8");
    expect(content2).toBe(content1);
  });

  it("overwrites stale content in dest on second run", () => {
    syncHooks(src, dest);
    writeFileSync(path.join(dest, "write", "enforce-plan-scope.mjs"), "STALE");
    syncHooks(src, dest);
    expect(readFileSync(path.join(dest, "write", "enforce-plan-scope.mjs"), "utf8")).toBe("// enforce-plan-scope");
  });
});

// backlog.fix.doctor-hook-drift-fixer-books-unverified-success — orphan prune helper.
describe("pruneExtraFiles()", () => {
  let root, src, dest, bak;

  beforeEach(() => {
    root = tmpDir("prune");
    src = path.join(root, "src");
    dest = path.join(root, ".routekit", "hooks");
    bak = path.join(root, ".routekit", "hooks.bak");
    buildSrc(src);
    syncHooks(src, dest);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("deletes each dest file absent from src (nested too), returns exactly the removed paths, keeps src files, clears extra-in-dest drift", () => {
    write(path.join(dest, "write", "retired-probe.mjs"), "// orphan");
    write(path.join(dest, "write", "nested", "deep", "retired-probe-2.mjs"), "// nested orphan");
    const before = readFileSync(path.join(dest, "read", "monitor-context.mjs"), "utf8");

    const result = pruneExtraFiles(src, dest);

    expect(result.removed.sort()).toEqual(
      [path.join("write", "nested", "deep", "retired-probe-2.mjs"), path.join("write", "retired-probe.mjs")].sort(),
    );
    expect(result.kept).toEqual([]);
    expect(existsSync(path.join(dest, "write", "retired-probe.mjs"))).toBe(false);
    expect(existsSync(path.join(dest, "write", "nested", "deep", "retired-probe-2.mjs"))).toBe(false);
    expect(readFileSync(path.join(dest, "read", "monitor-context.mjs"), "utf8")).toBe(before);
    expect(listFilesRecursive(dest)).toEqual(listFilesRecursive(src));
    const drift = checkDrift(src, dest);
    expect(drift.issues.filter((i) => i.startsWith("extra in dest"))).toEqual([]);
    expect(drift.ok).toBe(true);
  });

  it("never reads or deletes outside dest — a sibling .routekit/hooks.bak stays byte-identical", () => {
    write(path.join(bak, "write", "retired-probe.mjs"), "// parked tier");
    write(path.join(bak, "read", "monitor-context.mjs"), "// parked read tier");
    write(path.join(dest, "write", "retired-probe.mjs"), "// orphan");
    const snap = () => listFilesRecursive(bak).map((f) => [f, readFileSync(path.join(bak, f), "utf8")]);
    const before = snap();

    const result = pruneExtraFiles(src, dest);

    expect(result.removed).toEqual([path.join("write", "retired-probe.mjs")]);
    expect(snap()).toEqual(before);
    expect(before).toHaveLength(2);
  });

  it("a dest with no extra files → removed [] and kept [], nothing deleted", () => {
    const before = listFilesRecursive(dest);
    expect(pruneExtraFiles(src, dest)).toEqual({ removed: [], kept: [] });
    expect(listFilesRecursive(dest)).toEqual(before);
  });

  it("keep option: a kept extra stays byte-identical and is listed in kept, not removed; the other extra is deleted", () => {
    const keptRel = path.join("write", "retired-probe.mjs");
    const goneRel = path.join("read", "retired-probe-2.mjs");
    write(path.join(dest, keptRel), "// keep me");
    write(path.join(dest, goneRel), "// remove me");

    const result = pruneExtraFiles(src, dest, { keep: (rel) => rel === keptRel });

    expect(result.kept).toEqual([keptRel]);
    expect(result.removed).toEqual([goneRel]);
    expect(readFileSync(path.join(dest, keptRel), "utf8")).toBe("// keep me");
    expect(existsSync(path.join(dest, goneRel))).toBe(false);
  });

  it("backup option: called with each removed file's absolute path while it still exists; never for kept or src files", () => {
    const keptRel = path.join("write", "retired-probe.mjs");
    const goneRel = path.join("read", "retired-probe-2.mjs");
    write(path.join(dest, keptRel), "// keep me");
    write(path.join(dest, goneRel), "// remove me");
    const calls = [];
    const backup = (abs) => {
      calls.push({ abs, existed: existsSync(abs), content: readFileSync(abs, "utf8") });
    };

    const result = pruneExtraFiles(src, dest, { keep: (rel) => rel === keptRel, backup });

    expect(result.removed).toEqual([goneRel]);
    expect(calls).toEqual([{ abs: path.join(dest, goneRel), existed: true, content: "// remove me" }]);
  });

  it("backup option: a throwing backup leaves that file on disk", () => {
    const rel = path.join("write", "retired-probe.mjs");
    write(path.join(dest, rel), "// orphan");
    const backup = () => {
      throw new Error("EACCES: backup refused");
    };

    expect(() => pruneExtraFiles(src, dest, { backup })).toThrow("EACCES: backup refused");
    expect(readFileSync(path.join(dest, rel), "utf8")).toBe("// orphan");
  });

  it("an unlink that throws after an earlier delete carries pruneResult listing only the files removed before it", () => {
    write(path.join(dest, "write", "retired-probe.mjs"), "// orphan 1");
    write(path.join(dest, "read", "retired-probe-2.mjs"), "// orphan 2");
    const seen = [];
    const backup = (abs) => {
      seen.push(abs);
      if (seen.length === 2) rmSync(abs);
    };

    let caught;
    try {
      pruneExtraFiles(src, dest, { backup });
    } catch (err) {
      caught = err;
    }

    expect(seen).toHaveLength(2);
    expect(caught).toBeDefined();
    expect(caught.code).toBe("ENOENT");
    expect(caught.pruneResult.removed).toEqual([path.relative(dest, seen[0])]);
    expect(caught.pruneResult.kept).toEqual([]);
  });
});

describe("checkDrift()", () => {
  let src, dest;

  beforeEach(() => {
    src = tmpDir("src");
    dest = tmpDir("dest");
    buildSrc(src);
  });

  afterEach(() => {
    rmSync(src, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  });

  it("returns ok when dirs are identical", () => {
    syncHooks(src, dest);
    const result = checkDrift(src, dest);
    expect(result.ok).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("detects file missing from dest", () => {
    syncHooks(src, dest);
    rmSync(path.join(dest, "system", "guardrails-gate.mjs"));
    const result = checkDrift(src, dest);
    expect(result.ok).toBe(false);
    expect(result.issues.some(i => i.includes("guardrails-gate.mjs"))).toBe(true);
  });

  it("detects extra file in dest", () => {
    syncHooks(src, dest);
    write(path.join(dest, "write", "extra-hook.mjs"), "// extra");
    const result = checkDrift(src, dest);
    expect(result.ok).toBe(false);
    expect(result.issues.some(i => i.includes("extra-hook.mjs"))).toBe(true);
  });

  it("detects content difference", () => {
    syncHooks(src, dest);
    writeFileSync(path.join(dest, "read", "monitor-context.mjs"), "// DIFFERENT");
    const result = checkDrift(src, dest);
    expect(result.ok).toBe(false);
    expect(result.issues.some(i => i.includes("monitor-context.mjs"))).toBe(true);
  });

  it("reports correct counts", () => {
    syncHooks(src, dest);
    const result = checkDrift(src, dest);
    expect(result.srcCount).toBe(3);
    expect(result.destCount).toBe(3);
  });
});

// backlog.feat.hook-orphan-audit-guard — direction-strict reverse-orphan + drift scan.
describe("checkOrphans() — direction-strict deployed-tree scan", () => {
  let src, dest;
  beforeEach(() => {
    src = tmpDir("src");
    dest = tmpDir("dest");
    buildSrc(src);
  });
  afterEach(() => {
    rmSync(src, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  });

  it("ok when the deployed tree matches canonical", () => {
    syncHooks(src, dest);
    const r = checkOrphans(src, dest);
    expect(r.ok).toBe(true);
    expect(r.issues).toHaveLength(0);
  });

  it("flags a deployed-only ORPHAN (a deployed hook with no packages/hooks source)", () => {
    syncHooks(src, dest);
    write(path.join(dest, "write", "ghost-hook.mjs"), "// orphan");
    const r = checkOrphans(src, dest);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.includes("orphan") && i.includes("ghost-hook.mjs"))).toBe(true);
  });

  it("flags content DRIFT (deployed content differs from canonical)", () => {
    syncHooks(src, dest);
    writeFileSync(path.join(dest, "read", "monitor-context.mjs"), "// DIFFERENT");
    const r = checkOrphans(src, dest);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.includes("drift") && i.includes("monitor-context.mjs"))).toBe(true);
  });

  it("DIRECTION-STRICT: does NOT flag a canonical hook absent from the deployed tree (off-rail .bak tolerance)", () => {
    syncHooks(src, dest);
    rmSync(path.join(dest, "read", "monitor-context.mjs")); // simulate read/ tier moved to .bak off-rail
    rmSync(path.join(dest, "write"), { recursive: true, force: true }); // whole write/ tier moved off
    const r = checkOrphans(src, dest);
    expect(r.ok).toBe(true); // partial deployed tree is legitimate — no false positive
    expect(r.issues).toHaveLength(0);
  });

  it("EXCLUDES lib/: a deployed-only file under lib/ is not treated as an orphan", () => {
    syncHooks(src, dest);
    write(path.join(dest, "lib", "helper.mjs"), "// deployed-only lib, not a hook");
    const r = checkOrphans(src, dest);
    expect(r.ok).toBe(true);
    expect(r.issues).toHaveLength(0);
  });

  it("READ-ONLY: checkOrphans mutates neither src nor dest", () => {
    syncHooks(src, dest);
    write(path.join(dest, "system", "extra.mjs"), "// orphan");
    const before = listFilesRecursive(dest).join("|");
    checkOrphans(src, dest);
    expect(listFilesRecursive(dest).join("|")).toBe(before);
  });
});

// Off-rail guard — the sync-hooks trap fix. When an off-rail session is active (.routekit/hooks.bak
// present), regenerating .routekit/hooks/ would re-enable the moved read/write tiers mid-session.
describe("off-rail guard: isOffRailActive() + syncAll()", () => {
  let src, projectHooks, templateHooks, root;

  beforeEach(() => {
    root = tmpDir("root");
    src = tmpDir("src");
    projectHooks = path.join(root, ".routekit", "hooks");
    templateHooks = tmpDir("template");
    buildSrc(src);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
    rmSync(templateHooks, { recursive: true, force: true });
  });

  it("isOffRailActive() is true only when .routekit/hooks.bak exists", () => {
    expect(isOffRailActive(root)).toBe(false);
    mkdirSync(path.join(root, ".routekit", "hooks.bak"), { recursive: true });
    expect(isOffRailActive(root)).toBe(true);
  });

  it("off-rail: SKIPS .routekit/hooks regen but still syncs the template seed", () => {
    const result = syncAll({ src, projectHooks, templateHooks, offRailActive: true });
    expect(result.skippedProject).toBe(true);
    expect(result.projectSynced).toBeNull();
    // Project hooks were NOT (re)created — the moved tiers stay off.
    expect(existsSync(path.join(projectHooks, "write", "enforce-plan-scope.mjs"))).toBe(false);
    // Template seed (inert) is still synced.
    expect(result.templateSynced.length).toBe(3);
    expect(existsSync(path.join(templateHooks, "write", "enforce-plan-scope.mjs"))).toBe(true);
  });

  it("on-rail: syncs BOTH the project tree and the template seed", () => {
    const result = syncAll({ src, projectHooks, templateHooks, offRailActive: false });
    expect(result.skippedProject).toBe(false);
    expect(result.projectSynced.length).toBe(3);
    expect(existsSync(path.join(projectHooks, "write", "enforce-plan-scope.mjs"))).toBe(true);
    expect(existsSync(path.join(templateHooks, "read", "monitor-context.mjs"))).toBe(true);
  });
});

describe("sync-hooks.mjs CLI --check mode", () => {
  // Always spawns --check. During an off-rail session (isOffRailSession) a non-zero exit is accepted only
  // when every stderr line is a [.routekit/hooks] content-drift line for a deployed file still byte-equal
  // to HEAD: the deployed system tier is rewritten only by rks_guardrails_on's hook deploy. Every other
  // issue fails, off-rail included (backlog.fix.hooks-guardrails-env-off-switch-removed).
  it("exits 0 when packages/hooks and templates/generic/.routekit/hooks are in sync", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const result = spawnSync(process.execPath, [SCRIPT, "--check"], {
      encoding: "utf8",
      timeout: 15_000,
      cwd: root,
    });
    expect(result.error).toBeUndefined();
    if (result.status !== 0 && isOffRailSession(root)) {
      expect(offRailSyncCheckProblems(root, result)).toEqual([]);
      return;
    }
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("No drift");
  });
});

describe("listFilesRecursive()", () => {
  let dir;

  beforeEach(() => { dir = tmpDir("list"); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("returns sorted relative paths", () => {
    write(path.join(dir, "b.mjs"), "b");
    write(path.join(dir, "sub", "a.mjs"), "a");
    const files = listFilesRecursive(dir);
    expect(files).toEqual(["b.mjs", path.join("sub", "a.mjs")]);
  });

  it("returns empty array for non-existent directory", () => {
    expect(listFilesRecursive(path.join(dir, "nonexistent"))).toEqual([]);
  });
});
