// Binds the pre-v0.85.0 held done-in-code and superseded entries to the real sweep manifest
// (backlog.chore.backlog-sweep-pre-v0-85-held-done-in-code). No subprocesses are spawned.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MANIFEST = path.join(REPO_ROOT, "scripts", "backlog-archive-manifest.json");
const STORY = "backlog.chore.backlog-sweep-pre-v0-85-held-done-in-code";

// Ids are written WITHOUT their leading "backlog." segment and rebuilt at runtime, so this file
// never mentions a full story id: scripts/backlog-archive-sweep.mjs holds a cohort S (shelve)
// proposal as test_id_reference while a file under tests/ names its id, and a literal id here
// would keep pre-cutoff stories live in a later --cutoff run.
const full = (stripped) => ["backlog", stripped].join(".");

const DONE_IDS = [
  "feat.phase-machine-add-committed-phase-and-2branch-ops",
  "feat.phase-machine-collapse-implemented-into-integrated",
  "fix.phases-ship-transition-integrated",
  "fix.decompose-invalid-phase-decomposed",
  "feat.test-suite-tier-2-unit-tier-bloat-audit",
  "feat.agent-prompt-move-to-rks",
  "feat.migrate-agent-prompts-to-rks-prompts",
  "feat.read-provenance-session-write-ledger",
  "fix.release-parameterize-branch-config",
  "fix.release-premutation-divergence-gate",
  "fix.release-resumable-rerun",
  "feat.post-release-smoke-verification",
  "feat.conversational-first-run-onboarder",
  "feat.phase-machine-r8-migrate-implemented-stories-to-integrated",
  "feat.delete-stale-notes-agent-prompts",
  "feat.fix.how-to-link-cleanup",
  "feat.git-agent-read-tools",
  "feat.rag-embed-cli-files-flag",
  "feat.scaffold-runs-npm-install",
  "feat.stack-template-deterministic-test-env",
  "fix.ci-phases-rename-stale-assertions",
  "fix.dendron-valid-phases-import",
  "fix.dendron-writes-no-auto-commit",
  "fix.doctor-self-sync-deletes-skill-dirs",
  "fix.hook-chain-dendron-update-field-blocked-in-init-state",
  "fix.memory-save-commit-before-embed",
  "fix.mock-commit-and-embed-in-exec-commit-staging-test",
  "fix.plan-worker-opaque-failure",
  "fix.rag-classifier-wrong-implemented-namespace",
  "fix.rag-embed-classifier-output-not-reaching-lancedb",
  "fix.rag-stale-after-file-delete",
  "fix.release-single-tag-push",
  "fix.replan-resets-phase-before-exec-start",
  "fix.rks-plan.not-ready-short-circuit",
  "fix.server-mjs-cli-import-fatal",
].map(full);

const SUPERSEDED = Object.fromEntries(
  [
    ["docs.public.canon.getting-started", "z_implemented.fix.public-getting-started-credentials-and-phase"],
    ["fix.ci-governor-prompt-and-research-prompt", ["fix.ci-governor-prompt-rename-and-force-exit", "fix.governor-checkpoint-allowance-retired"]],
    ["docs.canon-phase-state-machine-v2-sweep", "z_implemented.fix.canon-phase-state-machine-coupling"],
  ].map(([id, by]) => [full(id), Array.isArray(by) ? by.map(full) : full(by)]),
);

const STAY_LIVE = [
  "feat.delete-stale-governor-prompt-orphan",
  "fix.shared-git-repo-template-test-helper",
  "fix.exclude-git-release-test-from-unit-config",
  "feat.governor-state-machine-p1",
  "feat.readme-public-launch-update",
  "feat.memory-write-redirect-hook",
  "fix.release-late-bump-complete-rollback",
  "feat.phase-machine-migrate-rks-release-to-advance-phase",
  "feat.telemetry-export-redacted-bundle",
  "feat.fix-onboard-skill-discovery-and-rename",
  "feat.hooks-tier-subdirectory-restructure",
  "fix.integration-suite-sweeps-tests-with-implicit-prereqs",
  "feat.delete-dead-mcp-router-scripts",
  "feat.fix.offrail-roots-expansion",
  "feat.fix.pre-release-fixes",
  "feat.github-mcp-guardrails",
  "feat.phase-machine-add-legacy-op-aliases-and-migrate-safe-writers",
  "feat.rks-onboarder-reachable",
  "feat.fix.mcp-json-projectid-env-vars",
  "feat.fix.pre-release-mcp-and-publish-cleanup",
  "feat.publish-include-glob-effective",
  "feat.rag-embed-telemetry",
  "feat.readme-remove-stale-autonomy-limitation",
  "feat.release-harden.fresh-clone-bootstrap",
  "feat.release-harden.publish-exclude-and-bak-cleanup",
  "feat.test-suite-tier-2-5-move-root-level-integration-tests",
  "feat.vocab-drop-design-governor",
  "fix.child-hook-dependency-vendoring",
  "fix.child-lifecycle-ci-timeouts",
  "fix.governor-subagent-ungoverned-builtin-tools",
  "feat.rag-citation-quality",
  "fix.arch-governor-open-flow-cannot-persist-verdict",
  "fix.ci-failures-post-release-blockers",
  "fix.off-rail-delete-branch-silent-failure",
  "fix.plan-review-validates-target-coverage",
  "fix.stale-governor-prompt-test-fixtures",
  "fix.token-cost-telemetry-null-schema",
  "research.telemetry-and-ci-observability-audit",
  "feat.us287-shield-highway-marker",
  "fix.sync-lockfile-telemetry-extraction",
  "fix.mock-rag-tools-in-plan-quality-test",
  "fix.mock-slow-unit-tests",
  "feat.ci-path-filtered-jobs",
  "chore.remove-committed-worktree-gitlinks",
  "feat.oneshot-agents-yaml-model-selection",
  "fix.arch-item2-parity-obligation",
  "fix.plan-gate-discards-readiness-warnings",
  "fix.plan-review-completeness-check-never-runs",
  "fix.ci-governor-prompt-rename-and-force-exit",
].map(full);

function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
}

function namesStory(entry, key) {
  return Boolean(entry) && typeof entry[key] === "string" && entry[key].includes(STORY);
}

function ourDone(manifest) {
  return manifest.doneInCode.filter((e) => namesStory(e, "$comment"));
}

function ourArchive(manifest) {
  return manifest.archive.filter((e) => namesStory(e, "reason"));
}

function noteResolves(id) {
  const p = path.join(REPO_ROOT, "notes", `${id}.md`);
  return fs.existsSync(p) && fs.statSync(p).isFile();
}

describe("pre-v0.85 held done-in-code manifest entries", () => {
  it("doneInCode carries exactly the 35 authored entries naming this story", () => {
    const ours = ourDone(readManifest());
    expect(DONE_IDS.length).toBe(35);
    expect(ours.map((e) => e.id).sort()).toEqual([...DONE_IDS].sort());
    const withoutEvidence = ours.filter((e) => !Array.isArray(e.evidence) || e.evidence.length === 0).map((e) => e.id);
    expect(withoutEvidence).toEqual([]);
  });

  it("archive carries exactly the 3 authored superseded entries naming this story", () => {
    const ours = ourArchive(readManifest());
    expect(ours.map((e) => e.id).sort()).toEqual(Object.keys(SUPERSEDED).sort());
    const mismatched = ours
      .filter((e) => e.kind !== "superseded" || JSON.stringify(e.supersededBy) !== JSON.stringify(SUPERSEDED[e.id]))
      .map((e) => e.id);
    expect(mismatched).toEqual([]);
  });

  it("every evidence literal of the new entries is contained in its cited in-repo file", () => {
    const ours = ourDone(readManifest());
    const misses = [];
    let checked = 0;
    for (const e of ours) {
      for (const ev of e.evidence) {
        checked += 1;
        const abs = path.resolve(REPO_ROOT, ev.file);
        if (!abs.startsWith(REPO_ROOT + path.sep)) {
          misses.push(`${e.id} outside repo: ${ev.file}`);
        } else if (!fs.existsSync(abs)) {
          misses.push(`${e.id} missing file: ${ev.file}`);
        } else if (!fs.readFileSync(abs, "utf8").includes(ev.literal)) {
          misses.push(`${e.id} ${ev.file} :: ${ev.literal}`);
        }
      }
    }
    expect(ours.length).toBe(35);
    expect(checked).toBeGreaterThanOrEqual(35);
    expect(misses).toEqual([]);
  });

  it("every supersededBy of the new archive entries resolves to a top-level note", () => {
    const ours = ourArchive(readManifest());
    const unresolved = [];
    let checked = 0;
    for (const e of ours) {
      const by = Array.isArray(e.supersededBy) ? e.supersededBy : [e.supersededBy];
      for (const s of by) {
        checked += 1;
        if (typeof s !== "string" || !noteResolves(s)) unresolved.push(`${e.id} -> ${s}`);
      }
    }
    expect(checked).toBe(4);
    expect(unresolved).toEqual([]);
  });

  it("no id appears in more than one manifest list and held keeps its two pre-cutoff entries", () => {
    const manifest = readManifest();
    const listsById = new Map();
    for (const name of ["doneInCode", "archive", "held", "shelve"]) {
      const list = Array.isArray(manifest[name]) ? manifest[name] : [];
      const ids = new Set(list.map((e) => (typeof e === "string" ? e : e && e.id)).filter((id) => typeof id === "string"));
      for (const id of ids) listsById.set(id, [...(listsById.get(id) || []), name]);
    }
    const conflicts = [...listsById].filter(([, names]) => names.length > 1).map(([id, names]) => `${id}: ${names.join(", ")}`);
    expect(conflicts).toEqual([]);
    const heldIds = manifest.held.map((e) => e.id);
    expect(heldIds).toContain(full("feat.governor-state-machine-p1"));
    expect(heldIds).toContain(full("feat.readme-public-launch-update"));
  });

  it("no stay-live story has a doneInCode or archive entry", () => {
    const manifest = readManifest();
    expect(STAY_LIVE.length).toBe(49);
    const named = STAY_LIVE.filter(
      (id) => manifest.doneInCode.some((e) => e.id === id) || manifest.archive.some((e) => e.id === id),
    );
    expect(named).toEqual([]);
  });

  it("each new id appears exactly once in its manifest list", () => {
    const manifest = readManifest();
    const count = (list, id) => list.filter((e) => e && e.id === id).length;
    const doneNotOnce = DONE_IDS.filter((id) => count(manifest.doneInCode, id) !== 1);
    const archiveNotOnce = Object.keys(SUPERSEDED).filter((id) => count(manifest.archive, id) !== 1);
    expect(doneNotOnce).toEqual([]);
    expect(archiveNotOnce).toEqual([]);
  });

  it("no doneInCode evidence cites a hook tier that an off-rail session relocates", () => {
    // rks_guardrails_off moves these tiers to .routekit/hooks.bak/, so evidence citing them fails
    // containment for the whole off-rail session. Pinned to the source line: a tier change fails here.
    const audit = fs.readFileSync(path.join(REPO_ROOT, "packages", "mcp-rks", "src", "server", "guardrails-audit.mjs"), "utf8");
    expect(audit.includes("const RELOCATABLE_TIERS = ['write', 'read'];")).toBe(true);
    const relocated = [".routekit/hooks/write/", ".routekit/hooks/read/"];
    const files = [];
    const walk = (node) => {
      if (Array.isArray(node)) {
        for (const n of node) walk(n);
        return;
      }
      if (node && typeof node === "object") {
        if (typeof node.file === "string") files.push(node.file);
        for (const v of Object.values(node)) walk(v);
      }
    };
    walk(readManifest().doneInCode);
    expect(files.length).toBeGreaterThan(0);
    const offending = files.filter((f) => {
      const norm = path.posix.normalize(f.split(path.win32.sep).join(path.posix.sep));
      return relocated.some((prefix) => norm.startsWith(prefix));
    });
    expect(offending).toEqual([]);
  });
});
