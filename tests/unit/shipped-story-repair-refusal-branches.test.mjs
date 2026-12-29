/**
 * Witness for backlog.fix.shipped-story-repair-refusal-branches-pinned.
 *
 * repairPhaseToIntegrated sends a ready story to repairShippedStoryFromRecoveryPhase. Its refusals
 * recovery_edge_missing, phase_write_failed and phase_write_not_observed, and the review-record
 * gate's review_record_unreadable on this route, each get a direct test here. The doubles are
 * pass-through by default; the control test proves they are wired and do not change the success path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const h = vi.hoisted(() => ({ dropEdge: false, writeMode: "real", writeCalls: [], emitted: [] }));

// PHASE_MACHINE.recoveryEdges is read through a getter, so one test can hide the
// shipped_story_repair edge while SHIPPED_REPAIR_FROM_PHASES (computed at module load) keeps ready.
vi.mock("../../packages/mcp-rks/src/workflow/phases.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const machine = { ...actual.PHASE_MACHINE };
  Object.defineProperty(machine, "recoveryEdges", {
    enumerable: true,
    get: () =>
      h.dropEdge
        ? actual.PHASE_MACHINE.recoveryEdges.filter((e) => e.name !== "shipped_story_repair")
        : actual.PHASE_MACHINE.recoveryEdges,
  });
  return { ...actual, PHASE_MACHINE: machine };
});

// updateField is recorded, and per test either passed through, made to throw, or made a no-op.
vi.mock("../../packages/mcp-rks/src/dendron.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    updateField: (...args) => {
      h.writeCalls.push(args);
      if (h.writeMode === "throw") throw new Error("injected phase write failure");
      if (h.writeMode === "noop") return { ok: true };
      return actual.updateField(...args);
    },
  };
});

// emit is captured instead of written; every other collector member is the real one.
vi.mock("@routekit/telemetry", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ensureTelemetryStorage: (...args) => {
      const real = actual.ensureTelemetryStorage(...args);
      return new Proxy(real, {
        get(target, key) {
          if (key === "emit") {
            return (type, projectId, payload) => {
              h.emitted.push({ type, projectId, payload });
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});

import { repairPhaseToIntegrated } from "../../packages/mcp-rks/src/workflow/auto-phase.mjs";
import * as phases from "../../packages/mcp-rks/src/workflow/phases.mjs";

const TIMEOUT = 20_000;
const g = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT });
const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_NOSYSTEM"];

let root;
let home;
let savedEnv;

beforeEach(() => {
  h.dropEdge = false;
  h.writeMode = "real";
  h.writeCalls.length = 0;
  h.emitted.length = 0;
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-shipped-repair-home-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-shipped-repair-"));
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  g(root, ["init", "-b", "staging"]);
  g(root, ["config", "user.email", "t@t"]);
  g(root, ["config", "user.name", "t"]);
  g(root, ["config", "commit.gpgsign", "false"]);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

function writeStory(id, phase) {
  fs.writeFileSync(
    path.join(root, "notes", `${id}.md`),
    `---\nid: "${id}"\ntitle: "T"\ncreated: 1\nupdated: 2\nphase: "${phase}"\n---\n\n## Problem\n\nbody\n`,
  );
}

/** A commit carrying the line-exact `Story: <id>` trailer, the only evidence this route admits. */
function commitWithTrailer(storyId) {
  fs.writeFileSync(path.join(root, "src.mjs"), `// ${Math.random()}\n`);
  g(root, ["add", "-A"]);
  g(root, ["commit", "-m", `feat(off-rail): work\n\nSession: abc\nStory: ${storyId}`]);
  return g(root, ["rev-parse", "HEAD"]).trim();
}

const phaseOf = (id) =>
  /phase:\s*"([^"]+)"/.exec(fs.readFileSync(path.join(root, "notes", `${id}.md`), "utf8"))?.[1];

const repair = (id, opts) => repairPhaseToIntegrated(root, id, "p", { integrationBranch: "staging", ...opts });

const transitionsFor = (id) =>
  h.emitted.filter((e) => e.type === "auto_phase.transition" && e.payload?.problemId === id);

describe("shipped_story_repair refusal branches on a ready story", () => {
  it("refuses with recovery_edge_missing when the shipped_story_repair edge does not admit ready", async () => {
    const id = "backlog.fix.edge-missing-witness";
    writeStory(id, "ready");
    const sha = commitWithTrailer(id);
    h.dropEdge = true;
    // Preconditions: the route is still entered (ready is in SHIPPED_REPAIR_FROM_PHASES), but the
    // machine the module reads has no shipped_story_repair edge.
    expect(phases.SHIPPED_REPAIR_FROM_PHASES).toContain("ready");
    expect(phases.PHASE_MACHINE.recoveryEdges.some((e) => e.name === "shipped_story_repair")).toBe(false);

    const res = await repair(id);

    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe("recovery_edge_missing");
    expect(res.from).toBe("ready");
    expect(res.evidence.form).toBe("trailer");
    expect(res.evidence.commit).toBe(sha);
    expect(h.writeCalls).toHaveLength(0);
    expect(phaseOf(id)).toBe("ready");
  });

  it("refuses with phase_write_failed when the phase write throws", async () => {
    const id = "backlog.fix.write-failed-witness";
    writeStory(id, "ready");
    commitWithTrailer(id);
    h.writeMode = "throw";

    const res = await repair(id);

    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe("phase_write_failed");
    expect(typeof res.error).toBe("string");
    expect(res.error).toContain("injected phase write failure");
    expect(h.writeCalls).toHaveLength(1);
    expect(h.writeCalls[0].slice(1, 4)).toEqual([id, "phase", "integrated"]);
    expect(transitionsFor(id)).toHaveLength(0);
    expect(phaseOf(id)).toBe("ready");
  });

  it("refuses with phase_write_not_observed when the phase write returns without writing", async () => {
    const id = "backlog.fix.write-not-observed-witness";
    writeStory(id, "ready");
    commitWithTrailer(id);
    h.writeMode = "noop";

    const res = await repair(id);

    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe("phase_write_not_observed");
    expect(res.observedPhase).toBe("ready");
    expect(h.writeCalls).toHaveLength(1);
    expect(transitionsFor(id)).toHaveLength(0);
    expect(phaseOf(id)).toBe("ready");
  });

  it("refuses with review_record_unreadable on the ready route when the review record is unreadable", async () => {
    const id = "backlog.fix.unreadable-record-witness";
    writeStory(id, "ready");
    commitWithTrailer(id);
    const dir = path.join(root, ".rks", "state", "truncated-review");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), "{ not json");

    const res = await repair(id);

    expect(res.ok).toBe(false);
    expect(res.repaired).toBe(false);
    expect(res.reason).toBe("review_record_unreadable");
    expect(res.from).toBe("ready");
    expect(res.recordFile).toBe(path.join(".rks", "state", "truncated-review", `${id}.json`));
    expect(h.writeCalls).toHaveLength(0);
    expect(phaseOf(id)).toBe("ready");
  });

  it("control - with the write passed through the story advances to integrated and one auto_phase.transition is emitted", async () => {
    const id = "backlog.fix.control-witness";
    writeStory(id, "ready");
    commitWithTrailer(id);

    const res = await repair(id);

    expect(res.ok).toBe(true);
    expect(res.repaired).toBe(true);
    expect(res.route).toBe("shipped_story_repair");
    expect(res.to).toBe("integrated");
    expect(h.writeCalls).toHaveLength(1);
    expect(phaseOf(id)).toBe("integrated");
    const events = transitionsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0].payload.operation).toBe("shipped_story_repair");
  });
});

describe("shipped-story-repair-refusal-branches test file content", () => {
  it("carries no create-file directive line and begins with its doc comment", () => {
    const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    // The directive is assembled at run time so this file never holds it literally.
    const directive = ["//", "CREATE", "FILE:"].join(" ");
    const directiveLines = src.split("\n").filter((line) => line.trimStart().startsWith(directive));
    expect(src.startsWith("/**")).toBe(true);
    expect(directiveLines).toEqual([]);
  });
});
