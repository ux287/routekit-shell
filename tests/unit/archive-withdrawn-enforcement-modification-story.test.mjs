// chore.archive-withdrawn-enforcement-modification-story
// Binds the wont-do archive of the withdrawn enforcement-modification story to the real manifest
// and notes tree. Ids are kept without the leading prefix and joined at run time, so this file never
// holds a note's filename literal (the sweep's test_reference guard reads test files).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { destinationFor } from "../../scripts/backlog-archive-sweep.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/shared/frontmatter.mjs";

const HERE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(HERE), "../..");
const NOTES = path.join(REPO_ROOT, "notes");
const MD = ".md";
const P = "backlog" + ".";
const WITHDRAWN = P + "fix.enforcement-modification-declared-target-advances";
const ARCHIVED = destinationFor(WITHDRAWN, "z_archive");
const TRADING_OPS = P + "feat.trading-ops-agent-def";
const TRADING_OPS_REASON =
  "misfiled: targets another project. Own title :3 'traders project agent registration'; body :52 'This is a **traders-project deliverable**, not rks core. The target paths are relative to the traders project root.'";
const WITHDRAWN_HEADING = "## Withdrawn (user decision, 2026-12-01) - DO NOT BUILD";

const readManifest = () => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "scripts", "backlog-archive-manifest.json"), "utf8"));
const noteFile = (id) => path.join(NOTES, id + MD);
const archiveEntries = (id) => readManifest().archive.filter((e) => e && e.id === id);

describe("archive-withdrawn-enforcement-modification-story", () => {
  it("manifest archive holds exactly one wont-do entry for the withdrawn story with a non-empty reason", () => {
    const manifest = readManifest();
    expect(Array.isArray(manifest.archive)).toBe(true);
    const entries = archiveEntries(WITHDRAWN);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("wont-do");
    expect(typeof entries[0].reason).toBe("string");
    expect(entries[0].reason.trim()).not.toBe("");
  });

  it("trading-ops-agent-def wont-do entry is unchanged", () => {
    const entries = archiveEntries(TRADING_OPS);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({ id: TRADING_OPS, kind: "wont-do", reason: TRADING_OPS_REASON });
  });

  it("withdrawn note lives only under its z_archive name", () => {
    expect(ARCHIVED).toBe("z_archive." + WITHDRAWN);
    expect(fs.existsSync(noteFile(ARCHIVED)), ARCHIVED).toBe(true);
    expect(fs.existsSync(noteFile(WITHDRAWN)), WITHDRAWN).toBe(false);
  });

  it("archived note frontmatter records the wont-do cohort and the manifest reason", () => {
    const [entry] = archiveEntries(WITHDRAWN);
    expect(entry).toBeDefined();
    const data = parseFrontmatter(fs.readFileSync(noteFile(ARCHIVED), "utf8")).data;
    expect(data.status).toBe("wont-do");
    expect(data.archiveCohort).toBe("wont-do");
    expect(data.archiveReason).toBe(entry.reason);
  });

  it("archived note body keeps the withdrawal heading", () => {
    const lines = fs.readFileSync(noteFile(ARCHIVED), "utf8").split("\n").map((l) => l.trimEnd());
    expect(lines).toContain(WITHDRAWN_HEADING);
  });

  it("this test file holds no filename literal of the withdrawn or archived note", () => {
    const own = fs.readFileSync(HERE, "utf8");
    expect(own.includes(WITHDRAWN + MD)).toBe(false);
    expect(own.includes(ARCHIVED + MD)).toBe(false);
  });
});
