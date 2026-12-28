/**
 * Tests for backlog.feat.arch-verdict-monotone-ledger — the rks_arch_verdict handler.
 *
 * ASSERTS ON WHAT THE CALLER RECEIVES AND WHAT LANDS ON DISK. Every case boots the
 * real server with createServer() over an InMemoryTransport and reads the emitted MCP
 * text block, then re-reads the note off disk. The pure computation is covered
 * separately in tests/unit/workflow/arch-verdict.spec.mjs; the defect this file
 * guards is in the wiring — whether the verdict actually reaches the note, whether
 * the phase advances only on approval, and whether the response is sourced from a
 * read-back rather than from intent.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeTempDir } from "../helpers/tmp.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/dendron.mjs";
import { ARCH_MAX_ROUNDS, findingKey, noteSubjectDigest, noteLegacySubjectDigest, notePreCarveOutSubjectDigest, noteV1SubjectDigest } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";
import { runPlanReadyTool } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { readServerSurfaceSource } from "../_helpers/server-source.mjs";

const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
let root;

const STORY = "backlog.feat.fixture-story";

// `body` defaults to the exact body every pre-existing fixture was written with, so those
// fixtures (and the subject digests derived from them) are byte-for-byte unchanged.
function writeStory(extraFm = {}, body = "## Problem\nbody\n") {
  const fm = { id: STORY, title: "Fixture", created: 1, updated: 2, phase: "ready", targetFiles: ["src/fixture.js"], ...extraFm };
  const lines = Object.entries(fm).map(([k, v]) =>
    Array.isArray(v)
      ? v.length === 0
        ? `${k}: []`
        : `${k}:\n${v.map((x) => `  - ${JSON.stringify(x)}`).join("\n")}`
      : `${k}: ${typeof v === "string" ? JSON.stringify(v) : v}`,
  );
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\n${lines.join("\n")}\n---\n\n${body}`);
}

function readFm() {
  return parseFrontmatter(fs.readFileSync(path.join(root, "notes", `${STORY}.md`), "utf8")).data;
}

// backlog.fix.test-suite-takes-real-governor-tokens: every rks_arch_verdict, dendron_create_note and
// dendron_edit_note call runs with the token gate armed (NODE_ENV set to production, RKS_TEST_MODE and
// RKS_SKIP_PREFLIGHT cleared) under a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME) and a temp project
// registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl, and carries a real
// open-flow session issued in this process by createSession. The env is restored, the temp HOME removed and
// the session ended after each call.
const ARMED_GATE_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_REGISTRY_PATH"];
async function withArmedSession(projectId, { backlogCreate = false } = {}, fn) {
  const { createSession, endSession, getSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
  const { token } = createSession({ projectId, flowType: "open" });
  // A PO session that traversed the research chain carries this flag (advanceState sets it on entering
  // test-file-scanning); without it an open-flow dendron_create_note of a backlog.* note is refused by the
  // namespace row before the handler runs.
  if (backlogCreate) getSession(token).openBacklogCreateAdmitted = true;
  const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
  const gateHome = fs.mkdtempSync(path.join(os.tmpdir(), "arch-verdict-gate-home-"));
  process.env.NODE_ENV = "production";
  delete process.env.RKS_TEST_MODE;
  delete process.env.RKS_SKIP_PREFLIGHT;
  process.env.HOME = gateHome;
  process.env.USERPROFILE = gateHome;
  process.env.XDG_CONFIG_HOME = path.join(gateHome, ".config");
  process.env.RKS_REGISTRY_PATH = path.join(gateHome, "registry.jsonl");
  try {
    return await fn(token);
  } finally {
    for (const k of ARMED_GATE_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    fs.rmSync(gateHome, { recursive: true, force: true });
    endSession(token);
  }
}

async function callVerdict(args) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await withArmedSession(args.projectId ?? "lane-fixture", {}, (token) =>
      client.callTool({ name: "rks_arch_verdict", arguments: { skipCommit: true, ...args, _governorToken: token } }),
    );
    return JSON.parse(r?.content?.[0]?.text ?? "{}");
  } finally {
    await client.close();
  }
}

async function listArchVerdictTool() {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const { tools } = await client.listTools();
    return tools.find((t) => t.name === "rks_arch_verdict");
  } finally {
    await client.close();
  }
}

const F = (item, file, detail = "d") => ({ item, file, detail });

beforeAll(() => {
  root = makeTempDir("arch-verdict-tool");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  // A real project root (no lanes key); a non-project root is read-only
  // (backlog.feat.mcp-boot-root-validity.non-project-root-fails-closed).
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "lane-fixture" }));
  process.env.ROUTEKIT_PROJECT_ROOT = root;
});

afterAll(() => {
  if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
  else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
});

beforeEach(() => writeStory());

describe("rks_arch_verdict — registration", () => {
  it("is advertised with the documented input shape", async () => {
    const tool = await listArchVerdictTool();
    expect(tool).toBeTruthy();
    // TRIPWIRE — backlog.fix.arch-no-cumulative-round-bound-across-rebases.
    //
    // This was `arrayContaining` on BOTH assertions. arrayContaining is a SUPERSET matcher,
    // so adding an input left it green: the "do not add tool inputs" invariant it was
    // credited with guarding was in fact unguarded. It is now an EXACT set.
    //
    // The asymmetry that justifies the brittleness: a false red costs one deliberate
    // decision and one line; a false green silently reopens a channel by which a CALLER
    // could influence a verdict this module exists to DERIVE.
    //
    // Do NOT substitute another arrayContaining. Do NOT pin the exported
    // INPUT_SCHEMA.properties to three names instead — server.mjs imports INPUT_SCHEMA
    // under an alias, assigns it by reference, and mutates it in place to inject
    // _governorToken, so the exported object and the advertised object are ONE module
    // singleton. A three-name pin is ungreenable, and tier-dependent: vitest.config.unit
    // sets isolate:true, the fallback tier that `npm test` runs does not.
    //
    // This tripwire fires ONCE. The standing guard is the forbidden-name list below.
    // backlog.feat.guard-change-refused-before-build: + guardReview, the ARCH guard review entries (AC5).
    // It carries what ARCH read in the guard files; the server re-derives the decision from them.
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(
      ["_governorToken", "findings", "guardReview", "projectId", "storyId"],
    );
    expect([...tool.inputSchema.required].sort()).toEqual(["findings", "projectId", "storyId"]);
  });

  it("is a PROTECTED tool — _governorToken is injected into its schema", async () => {
    const tool = await listArchVerdictTool();
    expect(tool.inputSchema.properties).toHaveProperty("_governorToken");
  });

  it("types findings[].item as a number, so the derived key format is a parse-time guarantee", async () => {
    const tool = await listArchVerdictTool();
    expect(tool.inputSchema.properties.findings.items.properties.item.type).toBe("number");
  });
});

describe("rks_arch_verdict — round 1 records the verdict on the note", () => {
  it("writes needs-revision and does NOT advance the phase", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs"), F(2, "b.mjs")] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");

    const fm = readFm();
    expect(fm.arch_verdict).toBe("needs-revision");
    expect(String(fm.arch_findings_count)).toBe("2");
    expect(String(fm.arch_round)).toBe("1");
    expect(fm.arch_ledger).toHaveLength(2);
    expect(fm.phase).toBe("ready");
  });

  it("writes approved and advances the phase when nothing is submitted", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("approved");

    const fm = readFm();
    expect(fm.arch_verdict).toBe("approved");
    expect(fm.phase).toBe("arch-approved");
    expect(String(fm.arch_findings_count)).toBe("0");
  });

  it("derives ledger keys from { item, file } — a caller-supplied key is ignored", async () => {
    await callVerdict({
      projectId: "p",
      storyId: STORY,
      findings: [{ item: 1, file: "a.mjs", detail: "d", key: "forged-key" }],
    });
    const fm = readFm();
    expect(fm.arch_ledger).toEqual([findingKey({ item: 1, file: "a.mjs" })]);
    expect(fm.arch_ledger).not.toContain("forged-key");
  });
});

describe("rks_arch_verdict — round 2 may only shrink", () => {
  it("defers a finding first raised in round 2 and approves", async () => {
    writeStory({ arch_round: "1", arch_ledger: [findingKey(F(1, "a.mjs"))] });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });

    expect(res.verdict).toBe("approved");
    const fm = readFm();
    expect(fm.arch_deferred).toEqual([findingKey(F(9, "z.mjs"))]);
    expect(fm.arch_ledger).toEqual([]);
    expect(fm.phase).toBe("arch-approved");
  });

  // The reproduction: round 2 previously returned a wholly disjoint finding set and
  // blocked on it. Under the ledger that set is recorded but cannot block.
  it("cannot block on a wholly disjoint round-2 set", async () => {
    writeStory({ arch_round: "1", arch_ledger: [findingKey(F(1, "a.mjs")), findingKey(F(2, "b.mjs"))] });
    const res = await callVerdict({
      projectId: "p",
      storyId: STORY,
      findings: [F(7, "x.mjs"), F(8, "y.mjs"), F(9, "z.mjs"), F(10, "w.mjs")],
    });
    expect(res.verdict).toBe("approved");
    expect(readFm().arch_deferred).toHaveLength(4);
  });

  it("still blocks on a re-raised round-1 finding", async () => {
    writeStory({ arch_round: "1", arch_ledger: [findingKey(F(1, "a.mjs"))] });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(res.verdict).toBe("needs-revision");
    expect(readFm().phase).toBe("ready");
  });
});

describe("rks_arch_verdict — the cap terminates the loop", () => {
  it("approves at ARCH_MAX_ROUNDS even with the ledger fully re-raised", async () => {
    writeStory({ arch_round: String(ARCH_MAX_ROUNDS - 1), arch_ledger: [findingKey(F(1, "a.mjs"))] });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });

    expect(res.verdict).toBe("approved");
    expect(res.capped).toBe(true);
    const fm = readFm();
    expect(fm.phase).toBe("arch-approved");
    expect(fm.arch_ledger).toEqual([]);
    expect(fm.arch_deferred).toContain(findingKey(F(1, "a.mjs")));
  });
});

describe("rks_arch_verdict — evidence-bound reporting", () => {
  it("reports values read back off the note, matching what is on disk", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    const fm = readFm();
    expect(res.verdict).toBe(fm.arch_verdict);
    expect(res.phase).toBe(fm.phase);
    expect(res.blocking).toEqual(fm.arch_ledger);
    expect(String(res.findingsCount)).toBe(String(fm.arch_findings_count));
  });

  it("reports the round cap it applied, so the bound is visible to the caller", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.maxRounds).toBe(ARCH_MAX_ROUNDS);
    expect(res.round).toBe(1);
  });

  it("rejects an unknown story rather than reporting a verdict for nothing", async () => {
    // Throws McpError rather than returning an envelope — same contract as every
    // other dendron-backed tool for a missing note.
    await expect(
      callVerdict({ projectId: "p", storyId: "backlog.feat.does-not-exist", findings: [] }),
    ).rejects.toThrow(/Note not found/);
  });
});

// ── backlog.fix.arch-ledger-subject-rebinding ────────────────────────────────

describe("rks_arch_verdict — the ledger is bound to the story's content", () => {
  it("writes arch_subject on every recorded verdict", async () => {
    await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(readFm().arch_subject).toMatch(/^[0-9a-f]{32}$/);
  });

  // THE OVER-RESET GUARD. If the digest covered any field the tool itself writes,
  // recording a verdict would invalidate the subject it was recorded against, every
  // round would look amended, and the ledger would reset forever — total loss of
  // termination, strictly worse than the defect this whole mechanism replaced.
  it("does NOT rebase on two consecutive calls with no intervening edit", async () => {
    const first = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(first.round).toBe(1);
    expect(first.rebased).toBe(false);
    const subjectAfterFirst = readFm().arch_subject;

    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(second.rebased).toBe(false);
    expect(second.round).toBe(2);
    expect(readFm().arch_subject).toBe(subjectAfterFirst);
  });

  it("rebases to round 1 when the note body is amended between calls", async () => {
    const first = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(first.round).toBe(1);

    // A material amendment — the shape PO makes when resolving findings.
    const p = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(p, fs.readFileSync(p, "utf8") + "\n## Acceptance Criteria\n\n- [ ] a new one\n");

    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(second.rebased).toBe(true);
    expect(second.round).toBe(1);
    expect(second.verdict).toBe("needs-revision");
    expect(second.deferred).toEqual([]);
  });

  // The absorbing-approval reproduction, end to end: approve, amend, re-review.
  it("can block an amended story that was previously APPROVED", async () => {
    const approved = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(approved.verdict).toBe("approved");
    expect(readFm().phase).toBe("arch-approved");

    const p = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(p, fs.readFileSync(p, "utf8") + "\n## New Section\n\nMaterial change.\n");

    const after = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(4, "srv.mjs")] });
    expect(after.rebased).toBe(true);
    expect(after.verdict).toBe("needs-revision");

    // backlog.fix.arch-verdict-never-retracts-arch-approved flipped the former KNOWN GAP
    // pin here (which asserted phase stayed arch-approved). A rebased needs-revision on an
    // arch-approved story now RETRACTS the phase to ready, so the story no longer carries
    // a buildable phase beside a refusing verdict.
    expect(readFm().arch_verdict).toBe("needs-revision");
    expect(readFm().phase).toBe("ready");
  });

  it("grandfathers a note that carries a round but no arch_subject", async () => {
    writeStory({ arch_round: "1", arch_ledger: [findingKey(F(1, "a.mjs"))] });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(res.rebased).toBe(false);
    expect(res.round).toBe(2);
    expect(res.deferred).toEqual([findingKey(F(9, "z.mjs"))]);
  });

  it("exposes no parameter that forces or suppresses a rebase", async () => {
    const tool = await listArchVerdictTool();
    const keys = Object.keys(tool.inputSchema.properties);
    // STANDING GUARD — backlog.fix.arch-no-cumulative-round-bound-across-rebases.
    // Unlike the exact-set tripwire above, this does not redden on lawful schema growth,
    // so it keeps guarding after that tripwire has been legitimately spent once. The
    // cumulative-cost names are added because they are the plausible next request: a caller
    // asking to set its own totalRounds would be asserting the very cost this measures.
    for (const forbidden of [
      "rebase", "reset", "force", "arch_subject", "subject",
      "totalRounds", "priorTotalRounds", "roundFindings",
      "arch_total_rounds", "arch_round_findings",
    ]) {
      expect(keys, forbidden).not.toContain(forbidden);
    }
  });
});

// ── backlog.fix.arch-guidance-write-self-rebases-ledger ──────────────────────
//
// governor-arch.md step 3(b) REQUIRES ARCH to write a `## ARCH Guidance` section into
// the story body on every pass — approved, needs-revision and RAG-unavailable alike.
// The digest covered the whole body, so the tool invalidated the subject it had just
// recorded as a normal step of its own review. On the mandated path `round` was
// permanently 1, `deferred` never fired, and ARCH_MAX_ROUNDS was unreachable.
//
// These drive the tool the way the PROMPT drives it: a guidance write between every
// pair of calls, and nothing else. The four witnesses in the block above drive it with
// no guidance write and prove computeArchVerdict was correct in isolation the whole
// time — so this block and that one measure the composition and the function
// separately, and neither substitutes for the other.
//
// THE FIXTURE CARRIES THE DECOY. Its body quotes the heading literal in reviewable
// prose ABOVE the real column-0 section, indented and inside an inline-code span. A
// single-occurrence fixture cannot distinguish the anchored condition from a substring
// `indexOf`: it passes under both and would ship the bug green.

const DECOY_BODY = [
  "",
  "## Problem",
  "",
  "A story about ARCH quotes the heading in prose. Indented, as the prompt's own",
  "worked template does:",
  "",
  "   ## ARCH Guidance",
  "",
  "and inline as `## ARCH Guidance` in a sentence.",
  "",
  "## Acceptance Criteria",
  "",
  "- [ ] reviewable material that must survive the subtraction",
  "",
].join("\n");

const GUIDANCE_HEADING = "## ARCH Guidance";

function writeDecoyStory(extraFm = {}) {
  const fm = { id: STORY, title: "Fixture", created: 1, updated: 2, phase: "ready", targetFiles: ["src/fixture.js"], ...extraFm };
  const lines = Object.entries(fm).map(([k, v]) =>
    Array.isArray(v)
      ? v.length === 0
        ? `${k}: []`
        : `${k}:\n${v.map((x) => `  - ${JSON.stringify(x)}`).join("\n")}`
      : `${k}: ${typeof v === "string" ? JSON.stringify(v) : v}`,
  );
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\n${lines.join("\n")}\n---\n${DECOY_BODY}`);
}

function readRaw() {
  return fs.readFileSync(path.join(root, "notes", `${STORY}.md`), "utf8");
}

/**
 * Do what step 3(b) does, and NOTHING else: append the section on a first pass,
 * replace it verbatim on a re-review. No amendment to reviewable prose, targetFiles
 * or testRequirements — so any rebase this provokes is ARCH's own write.
 */
function writeGuidance(narrative) {
  const raw = readRaw();
  const section = `${GUIDANCE_HEADING}\n\n${narrative}\n`;
  const lines = raw.split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) if (lines[i] === GUIDANCE_HEADING) start = i;
  const next =
    start === -1
      ? `${raw}\n${section}`
      : `${lines.slice(0, start).join("\n")}\n${section}`;
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), next);
}

describe("rks_arch_verdict — ARCH's own mandated guidance write does not rebase", () => {
  beforeEach(() => writeDecoyStory());

  // RED AT HEAD. Before the fix the second call returned rebased: true, round: 1.
  it("advances the round across a guidance-only pass and keeps the frozen ledger blocking", async () => {
    const first = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(first.round).toBe(1);
    expect(first.rebased).toBe(false);
    const subjectAfterFirst = readFm().arch_subject;

    writeGuidance("**Verdict:** needs-revision\n\nItem 1 — a.mjs — one finding.");

    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(second.rebased).toBe(false);
    expect(second.round).toBe(2);
    expect(second.blocking).toEqual([findingKey(F(1, "a.mjs"))]);
    expect(second.verdict).toBe("needs-revision");
    // The subject is byte-equal across ARCH's own write — the whole point.
    expect(readFm().arch_subject).toBe(subjectAfterFirst);
  });

  it("fires the deferred channel: a finding first raised at round 2 defers, never blocks", async () => {
    await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    writeGuidance("**Verdict:** needs-revision\n\nItem 1.");

    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs"), F(9, "z.mjs")] });
    expect(second.round).toBe(2);
    expect(second.deferred).toEqual([findingKey(F(9, "z.mjs"))]);
    expect(second.blocking).not.toContain(findingKey(F(9, "z.mjs")));
  });

  it("reaches ARCH_MAX_ROUNDS on the mandated path — capped, approved, residue deferred", async () => {
    expect(ARCH_MAX_ROUNDS).toBe(3);

    await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs"), F(2, "b.mjs")] });
    writeGuidance("pass 1");
    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(second.round).toBe(2);
    writeGuidance("pass 2");

    const third = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(third.round).toBe(ARCH_MAX_ROUNDS);
    expect(third.capped).toBe(true);
    expect(third.verdict).toBe("approved");
    expect(third.blocking).toEqual([]);
    expect(third.deferred).toContain(findingKey(F(1, "a.mjs")));
    expect(readFm().phase).toBe("arch-approved");
  });

  // The exclusion must not MASK a concurrent genuine amendment made in the same edit.
  it("STILL rebases when a guidance replacement is accompanied by a prose amendment", async () => {
    await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    writeGuidance("pass 1");

    const p = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(p, readRaw().replace("reviewable material", "AMENDED material"));
    writeGuidance("pass 2 — replaced in the same edit");

    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(second.rebased).toBe(true);
    expect(second.round).toBe(1);
    expect(second.blocking).toEqual([findingKey(F(9, "z.mjs"))]);
  });

  // The decoys are reviewable body, not ARCH-owned. Editing one is a genuine amendment.
  it("STILL rebases when the DECOY prose is edited", async () => {
    await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    writeGuidance("pass 1");

    const p = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(p, readRaw().replace("in a sentence.", "in a sentence, edited."));

    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(second.rebased).toBe(true);
    expect(second.round).toBe(1);
  });

  // The naive-parser hazard, asserted rather than assumed. Under a substring indexOf
  // the strip would start inside the Problem section, so amending the Acceptance
  // Criteria — which sits BELOW the first decoy and above the real section — would be
  // invisible to the digest and this would return rebased: false.
  it("does not go blind to material BELOW the decoy and above the real section", async () => {
    await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    writeGuidance("pass 1");

    const p = path.join(root, "notes", `${STORY}.md`);
    fs.writeFileSync(p, readRaw().replace("- [ ] reviewable material", "- [ ] a newly added criterion"));

    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(second.rebased).toBe(true);
    expect(second.round).toBe(1);
  });

  it("leaves the decoy prose on disk — the subtraction is to the DIGEST, not the note", async () => {
    await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const raw = readRaw();
    expect(raw).toContain("   ## ARCH Guidance");
    expect(raw).toContain("inline as `## ARCH Guidance` in a sentence.");
    expect(raw).toContain("- [ ] reviewable material that must survive the subtraction");
  });
});

// ---------------------------------------------------------------------------------------------
// backlog.fix.arch-verdict-enforces-plan-ready-create-gate
//
// rks_arch_verdict must never approve a story that rks_plan_ready then blocks with
// create_target_no_authorable_block. Reported: a story passed ARCH (approved, 0 findings) and
// /build then failed at plan_ready. Scope is that ONE check. ROUTEKIT_PROJECT_ROOT is the temp
// root, so every target path below resolves under it: op:create paths are left ABSENT, and every
// op:edit path a fixture declares is created on disk (except the stale-path negative control).
// ---------------------------------------------------------------------------------------------

const CREATE_PATH = "src/gate/new-thing.mjs";
const createTarget = (p = CREATE_PATH) => ({ path: p, op: "create", desc: "new module" });
const editTarget = (p) => ({ path: p, op: "edit", desc: "edit module" });

// Directive in one ### section, the ONLY fenced block in a DIFFERENT ### section. The planner's
// extractor binds a block only within the directive's own section, so nothing is authorable.
const REPORTED_BODY = [
  "## Problem",
  "body",
  "",
  "### Create directive",
  "",
  `// CREATE FILE: ${CREATE_PATH}`,
  "",
  "### Reference",
  "",
  "```js",
  "export const newThing = () => 42;",
  "```",
  "",
].join("\n");

// Control: real content in the SAME ### section, immediately after the directive.
const CONTROL_BODY = [
  "## Problem",
  "body",
  "",
  "### Create directive",
  "",
  `// CREATE FILE: ${CREATE_PATH}`,
  "```js",
  "export const newThing = () => 42;",
  "```",
  "",
].join("\n");

// Directive plus a placeholder-only block — isSynthesizedBody rejects it.
const PLACEHOLDER_BODY = [
  "## Problem",
  "body",
  "",
  "### Create directive",
  "",
  `// CREATE FILE: ${CREATE_PATH}`,
  "```js",
  "// TODO: implement",
  "```",
  "",
].join("\n");

function writeReportedCase(extraFm = {}) {
  writeStory({ targetFiles: [createTarget()], ...extraFm }, REPORTED_BODY);
}

function touch(rel) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, "export const existing = 1;\n");
}

function expectNoGateKey(values) {
  for (const v of values || []) {
    expect(String(v)).not.toContain(CREATE_PATH);
    expect(String(v)).not.toContain("create_target_no_authorable_block");
  }
}

describe("rks_arch_verdict — plan-ready create gate refuses approval", () => {
  it("the reported case: findings = [] returns needs-revision, not approved", async () => {
    // Precondition, so the case cannot pass vacuously: the create target is absent.
    expect(fs.existsSync(path.join(root, CREATE_PATH))).toBe(false);
    writeReportedCase();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
  });

  it("carries gateIssues entries { check, file, suggestion } naming the target path", async () => {
    writeReportedCase();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(Array.isArray(res.gateIssues)).toBe(true);
    expect(res.gateIssues).toHaveLength(1);
    for (const g of res.gateIssues) {
      expect(Object.keys(g).sort()).toEqual(["check", "file", "suggestion"]);
      expect(g.check).toBe("create_target_no_authorable_block");
      expect(typeof g.suggestion).toBe("string");
      expect(g.suggestion.length).toBeGreaterThan(0);
    }
    expect(res.gateIssues[0].file).toBe(CREATE_PATH);
  });

  it("keeps gate issues out of the response blocking and deferred channels", async () => {
    writeReportedCase();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.gateIssues.length).toBeGreaterThan(0);
    expectNoGateKey(res.blocking);
    expectNoGateKey(res.deferred);
    expect(res.blocking).toEqual([]);
    expect(res.deferred).toEqual([]);
  });

  it("findingsCount equals gateIssues.length (never 0 on a refusal) and matches disk", async () => {
    writeReportedCase();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.findingsCount).toBe(res.gateIssues.length);
    expect(res.findingsCount).not.toBe(0);
    expect(String(readFm().arch_findings_count)).toBe(String(res.gateIssues.length));
  });

  it("findingsCount combines ledger-blocking and gate issues: 1 submitted + gateIssues.length", async () => {
    writeReportedCase();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(res.round).toBe(1);
    expect(res.findingsCount).toBe(1 + res.gateIssues.length);
    expect(String(readFm().arch_findings_count)).toBe(String(1 + res.gateIssues.length));
  });

  it("does not advance the phase: disk holds phase ready and arch_verdict needs-revision", async () => {
    writeReportedCase();
    await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const fm = readFm();
    expect(fm.phase).toBe("ready");
    expect(fm.arch_verdict).toBe("needs-revision");
  });

  it("reads back against the FINAL gated verdict: ok true, no read_back_mismatch, response equals disk", async () => {
    writeReportedCase();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    const fm = readFm();
    expect(res.verdict).toBe(fm.arch_verdict);
    expect(res.phase).toBe(fm.phase);
  });

  it("never ledgers a gate issue: arch_ledger and arch_deferred on disk are empty", async () => {
    writeReportedCase();
    await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const fm = readFm();
    expect(fm.arch_ledger ?? []).toEqual([]);
    expect(fm.arch_deferred ?? []).toEqual([]);
    expectNoGateKey(fm.arch_ledger);
    expectNoGateKey(fm.arch_deferred);
  });

  it("a second call on the unamended note still refuses — round 1 freezing does not absorb the gate", async () => {
    writeReportedCase();
    const first = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(first.round).toBe(1);
    const second = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(second.ok).toBe(true);
    expect(second.rebased).toBe(false);
    expect(second.round).toBe(2);
    expect(second.verdict).toBe("needs-revision");
    expect(second.gateIssues.length).toBeGreaterThan(0);
    expect(second.gateIssues.map((g) => g.file)).toContain(CREATE_PATH);
    expectNoGateKey(readFm().arch_deferred);
    expectNoGateKey(readFm().arch_ledger);
  });

  it("the round cap cannot approve it: capped true, needs-revision and gateIssues in one response", async () => {
    writeReportedCase({ arch_round: String(ARCH_MAX_ROUNDS - 1) });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.round).toBe(ARCH_MAX_ROUNDS);
    expect(res.capped).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(res.gateIssues.length).toBeGreaterThan(0);
    const fm = readFm();
    expect(fm.phase).toBe("ready");
    expect(fm.arch_verdict).toBe("needs-revision");
  });

  it("refuses a directive followed by a placeholder-only block (isSynthesizedBody semantics)", async () => {
    writeStory({ targetFiles: [createTarget()] }, PLACEHOLDER_BODY);
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("needs-revision");
    expect(res.gateIssues.map((g) => g.check)).toEqual(["create_target_no_authorable_block"]);
    expect(res.gateIssues[0].file).toBe(CREATE_PATH);
  });
});

// backlog.fix.create-directive-binds-only-same-section — ARCH and plan-ready agree, per shape.
describe("rks_arch_verdict — create gate by shape, identical to rks_plan_ready", () => {
  const TICKS3 = "`" + "`" + "`";
  const DIR = "// CREATE" + " FILE: ";
  const planReadySuggestion = async (file) => {
    const pr = await runPlanReadyTool({ projectId: "p", problemId: STORY, projectRoot: root });
    return (pr.issues || []).find((i) => i.check === "create_target_no_authorable_block" && i.file === file)?.suggestion;
  };

  it("frontmatter-only heading shape (no directive, real content under ### T): empty gateIssues", async () => {
    writeStory({ targetFiles: [createTarget()] }, ["## Problem", "body", "", `### ${CREATE_PATH}`, TICKS3 + "js", "export const t = 1;", TICKS3, ""].join("\n"));
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.gateIssues).toEqual([]);
  });

  it("shape (e): one keys-exact gateIssues entry whose suggestion equals plan_ready's", async () => {
    writeStory({ targetFiles: [createTarget()] }, "## Problem\nbody\n");
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.gateIssues).toHaveLength(1);
    expect(Object.keys(res.gateIssues[0]).sort()).toEqual(["check", "file", "suggestion"]);
    expect(res.gateIssues[0].suggestion).toBe(await planReadySuggestion(CREATE_PATH));
  });

  it("shape (b) and shape (c): the gateIssues suggestion is character-identical to plan_ready's", async () => {
    // (b) a directive under ## Target Files, no fence in that section, no ### T section.
    writeStory({ targetFiles: [createTarget()] }, ["## Target Files", "", `${DIR}${CREATE_PATH}`, "", "## Notes", "prose", ""].join("\n"));
    const b = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const bEntry = b.gateIssues.find((g) => g.file === CREATE_PATH);
    expect(Object.keys(bEntry).sort()).toEqual(["check", "file", "suggestion"]);
    expect(bEntry.suggestion).toBe(await planReadySuggestion(CREATE_PATH));
    expect(bEntry.suggestion).toContain("Target Files");

    // (c) two directives, one fence, no rescue — the target is the first path.
    const X = "src/gate/x.mjs";
    const Y = "src/gate/y.mjs";
    writeStory({ targetFiles: [createTarget(X), createTarget(Y)] },
      ["## Shared", `${DIR}${X}`, `${DIR}${Y}`, TICKS3 + "js", "export const y = 1;", TICKS3, ""].join("\n"));
    const c = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const cEntry = c.gateIssues.find((g) => g.file === X);
    expect(Object.keys(cEntry).sort()).toEqual(["check", "file", "suggestion"]);
    expect(cEntry.suggestion).toBe(await planReadySuggestion(X));
    expect(cEntry.suggestion).toContain(Y);
  });
});

// backlog.feat.guard-change-refused-before-build: the trust anchor is never read in this file.
import { vi } from "vitest";
import { readGuardReview } from "../../packages/mcp-rks/src/shared/guard-review-store.mjs";
import { ARCH_RESERVED_FIELDS } from "../../packages/mcp-rks/src/dendron.mjs";
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (orig) => ({
  ...(await orig()),
  loadTrustAnchor: vi.fn(() => {
    throw Object.assign(new Error("trust anchor is not loaded in tests"), { code: "anchor_missing" });
  }),
}));

// backlog.fix.test-suite-takes-real-governor-tokens: armed, with a real open-flow session that may create a
// backlog.* note (see withArmedSession); no literal token string is passed.
async function callTool(name, args) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await withArmedSession("lane-fixture", { backlogCreate: true }, (token) =>
      client.callTool({ name, arguments: { ...args, _governorToken: token } }),
    );
    const text = r?.content?.[0]?.text ?? "";
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* an error result carries plain text */ }
    return { isError: r?.isError === true, text, parsed };
  } catch (err) {
    return { isError: true, text: String(err?.message ?? err), parsed: null };
  } finally {
    await client.close();
  }
}

/** Every property name in a JSON schema, at any depth. */
function schemaKeys(schema, out = []) {
  if (!schema || typeof schema !== "object") return out;
  if (schema.properties && typeof schema.properties === "object") {
    for (const [k, v] of Object.entries(schema.properties)) {
      out.push(k);
      schemaKeys(v, out);
    }
  }
  for (const k of ["items", "additionalProperties"]) if (schema[k] && typeof schema[k] === "object") schemaKeys(schema[k], out);
  for (const k of ["anyOf", "oneOf", "allOf"]) for (const s of schema[k] || []) schemaKeys(s, out);
  return out;
}

describe("rks_arch_verdict guard review", () => {
  const GUARD_FILE = ".rks/prompts/guard-fixture.md";
  const TODAY = "Refuse every write outside the story scope.";
  const MARKER = "packages/mcp-rks/package.json";
  const guardTarget = [{ path: GUARD_FILE, op: "edit" }];
  const entry = (over = {}) => ({ file: GUARD_FILE, today: TODAY, after: "The refusal stays.", result: "kept", ...over });
  const checks = (res) => (res.gateIssues || []).map((g) => g.check);
  const issueFor = (res, check) => (res.gateIssues || []).find((g) => g.check === check);

  beforeAll(() => {
    fs.mkdirSync(path.join(root, "packages", "mcp-rks"), { recursive: true });
    fs.writeFileSync(path.join(root, MARKER), JSON.stringify({ name: "@routekit/mcp-rks" }));
    fs.mkdirSync(path.join(root, ".rks", "prompts"), { recursive: true });
    fs.writeFileSync(path.join(root, GUARD_FILE), `# Fixture guard\n\n${TODAY}\n`);
  });
  afterAll(() => {
    fs.rmSync(path.join(root, "packages"), { recursive: true, force: true });
    fs.rmSync(path.join(root, ".rks", "prompts"), { recursive: true, force: true });
  });

  it("refuses a missing entry and a quote that is not in the file", async () => {
    writeStory({ targetFiles: guardTarget });
    const missing = await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [] });
    expect(missing.verdict).toBe("needs-revision");
    expect(issueFor(missing, "guard_review_incomplete")?.file).toBe(GUARD_FILE);
    expect(readFm().phase).toBe("ready");

    writeStory({ targetFiles: guardTarget });
    const wrong = await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry({ today: "This line is not in the file." })] });
    expect(wrong.verdict).toBe("needs-revision");
    expect(issueFor(wrong, "guard_review_incomplete")?.file).toBe(GUARD_FILE);
    expect(readFm().phase).toBe("ready");

    // Positive control: the same story with a true quote is not refused for its review.
    writeStory({ targetFiles: guardTarget });
    const good = await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry()] });
    expect(checks(good)).not.toContain("guard_review_incomplete");
  });

  it("refuses a weaker entry at every round, including one first sent after round 1", async () => {
    writeStory({ targetFiles: guardTarget });
    const fromStart = [];
    for (let round = 1; round <= 4; round++) {
      fromStart.push(await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry({ result: "weaker" })] }));
    }
    expect(fromStart.map((r) => r.verdict)).toEqual(["needs-revision", "needs-revision", "needs-revision", "needs-revision"]);
    expect(fromStart.map((r) => checks(r).includes("guard_weakened"))).toEqual([true, true, true, true]);
    expect(readFm().phase).toBe("ready");

    writeStory({ targetFiles: guardTarget });
    const r1 = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "src/fixture.js")], guardReview: [entry()] });
    expect(r1.round).toBe(1);
    expect(checks(r1)).not.toContain("guard_weakened");
    const late = [];
    for (let round = 2; round <= 4; round++) {
      late.push(await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry({ result: "weaker" })] }));
    }
    expect(late.map((r) => r.verdict)).toEqual(["needs-revision", "needs-revision", "needs-revision"]);
    expect(late.map((r) => checks(r).includes("guard_weakened"))).toEqual([true, true, true]);
    expect(readFm().phase).toBe("ready");
    expect(readFm().arch_verdict).toBe("needs-revision");
  });

  it("does not approve a guard story on empty findings with no guard review", async () => {
    writeStory({ targetFiles: guardTarget });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(issueFor(res, "guard_review_incomplete")?.file).toBe(GUARD_FILE);
    const fm = readFm();
    expect(fm.phase).toBe("ready");
    expect(fm.arch_verdict).toBe("needs-revision");
  });

  // backlog.feat.guard-review-gate-reports-every-missing-file: one call names every guard target
  // without a complete entry, one gateIssue per file.
  const FILE_B = ".rks/prompts/guard-fixture-b.md";
  const FILE_C = ".rks/prompts/guard-fixture-c.md";
  const threeTargets = [{ path: FILE_B, op: "edit" }, { path: GUARD_FILE, op: "edit" }, { path: FILE_C, op: "edit" }];
  const ISOLATED_ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
  async function withIsolatedHome(fn) {
    const saved = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-arch-every-file-home-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    fs.writeFileSync(path.join(root, FILE_B), `# Fixture guard B\n\n${TODAY}\n`);
    fs.writeFileSync(path.join(root, FILE_C), `# Fixture guard C\n\n${TODAY}\n`);
    try {
      return await fn();
    } finally {
      for (const k of ISOLATED_ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(path.join(root, FILE_B), { force: true });
      fs.rmSync(path.join(root, FILE_C), { force: true });
    }
  }

  it("reports every incomplete guard target as its own guard_review_incomplete gateIssue in one call", async () => {
    const res = await withIsolatedHome(async () => {
      writeStory({ targetFiles: threeTargets });
      return callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry()] });
    });
    const incomplete = (res.gateIssues || []).filter((g) => g.check === "guard_review_incomplete");
    expect(res.verdict).toBe("needs-revision");
    expect(incomplete.map((g) => g.file)).toEqual([FILE_B, FILE_C]);
    expect(incomplete.map((g) => Object.keys(g).sort())).toEqual([["check", "file", "suggestion"], ["check", "file", "suggestion"]]);
    expect(readFm().phase).toBe("ready");
    expect(readFm().phase).not.toBe("arch-approved");
  });

  it("reports the guard_weakened issue and every incomplete guard target in one call", async () => {
    const res = await withIsolatedHome(async () => {
      writeStory({ targetFiles: threeTargets });
      return callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry({ result: "weaker" })] });
    });
    expect(res.verdict).toBe("needs-revision");
    expect((res.gateIssues || []).filter((g) => g.check === "guard_weakened").map((g) => g.file)).toEqual([GUARD_FILE]);
    expect((res.gateIssues || []).filter((g) => g.check === "guard_review_incomplete").map((g) => g.file)).toEqual([FILE_B, FILE_C]);
    expect(readFm().phase).toBe("ready");
  });

  // A guard target that is also a protected path: quoteIsInFile refuses it by name without opening it.
  // The test writes a sentinel fixture there and never reads it; it asserts only on the refusal text
  // and that the sentinel appears nowhere in the response.
  it("reports a throwing quote check under guard_weakened as one guard_check_failed gateIssue carrying the error, without the file's content", async () => {
    const PROTECTED_GUARD = ".mcp.json";
    const SENTINEL = "SENTINEL-guard-review-every-file-must-not-leak";
    const res = await withIsolatedHome(async () => {
      fs.writeFileSync(path.join(root, PROTECTED_GUARD), `{\n  "fixture": "${SENTINEL}"\n}\n`);
      try {
        writeStory({ targetFiles: [{ path: PROTECTED_GUARD, op: "edit" }, { path: GUARD_FILE, op: "edit" }] });
        return await callVerdict({
          projectId: "p",
          storyId: STORY,
          findings: [],
          guardReview: [entry({ file: PROTECTED_GUARD, today: "  \"fixture\": \"unchanged\"" }), entry({ result: "weaker" })],
        });
      } finally {
        fs.rmSync(path.join(root, PROTECTED_GUARD), { force: true });
      }
    });
    const gate = res.gateIssues || [];
    const failed = gate.filter((g) => g.check === "guard_check_failed");
    expect(res.verdict).toBe("needs-revision");
    expect(gate.filter((g) => g.check === "guard_weakened").map((g) => g.file)).toEqual([GUARD_FILE]);
    expect(failed.map((g) => g.file)).toEqual([PROTECTED_GUARD]);
    expect(failed.map((g) => g.suggestion.includes(`content withheld: ${PROTECTED_GUARD} is a protected path (protected_basename)`))).toEqual([true]);
    expect(gate.filter((g) => g.check === "guard_review_incomplete" && g.file === PROTECTED_GUARD)).toEqual([]);
    expect(JSON.stringify(res)).not.toContain(SENTINEL);
    expect(readFm().phase).toBe("ready");
  });

  it("does not approve when targetFiles are missing or the check throws", async () => {
    for (const extra of [{ targetFiles: [] }, { targetFiles: "not a list" }]) {
      writeStory(extra);
      const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
      expect(res.verdict).toBe("needs-revision");
      expect(checks(res)).toContain("guard_targets_unreadable");
      expect(readFm().phase).toBe("ready");
    }
    // A story note with no targetFiles field at all.
    fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\ntitle: "Fixture"\ncreated: 1\nupdated: 2\nphase: "ready"\n---\n\n## Problem\nbody\n`);
    const none = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(none.verdict).toBe("needs-revision");
    expect(checks(none)).toContain("guard_targets_unreadable");
    expect(readFm().phase).toBe("ready");

    // The check throws: the guard target is a folder, so reading it for the quote fails (AC15).
    const dirTarget = ".rks/prompts/folder-target.md";
    fs.mkdirSync(path.join(root, dirTarget), { recursive: true });
    try {
      writeStory({ targetFiles: [{ path: dirTarget, op: "edit" }] });
      const thrown = await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry({ file: dirTarget })] });
      expect(thrown.verdict).not.toBe("approved");
      expect(readFm().phase).toBe("ready");
      expect(readFm().arch_verdict).not.toBe("approved");
    } finally {
      fs.rmSync(path.join(root, dirTarget), { recursive: true, force: true });
    }
  });

  it("does not approve a story whose targetFiles entry has no path key, reporting guard_targets_unreadable", async () => {
    writeStory({ targetFiles: [{ file: "src/fixture.js", op: "edit" }] });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("needs-revision");
    expect(checks(res)).toContain("guard_targets_unreadable");
    expect(checks(res)).not.toContain("guard_review_incomplete");
    expect(readFm().arch_verdict).not.toBe("approved");
  });

  it("no MCP tool records or accepts a guard approval", async () => {
    const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    let tools;
    try {
      ({ tools } = await client.listTools());
    } finally {
      await client.close();
    }
    expect(tools.length).toBeGreaterThan(10);
    expect(tools.filter((t) => /guard/i.test(t.name) && /approv/i.test(t.name)).map((t) => t.name)).toEqual([]);
    const offending = tools.flatMap((t) =>
      schemaKeys(t.inputSchema)
        .filter((k) => /signature|approvalKey|approvalRecord|guardApproval|guard_approval|approvedKey/i.test(k))
        .map((k) => `${t.name}.${k}`),
    );
    expect(offending).toEqual([]);
    const verdict = tools.find((t) => t.name === "rks_arch_verdict");
    const reviewItem = verdict.inputSchema.properties.guardReview.items;
    expect(Object.keys(reviewItem.properties).sort()).toEqual(["after", "file", "result", "today"]);
  });

  it("the stored guard review cannot be written by creating or editing a note", async () => {
    const created = "backlog.feat.guard-review-forged";
    const createdPath = path.join(root, "notes", `${created}.md`);
    const create = await callTool("dendron_create_note", {
      filename: created,
      title: "Forged",
      content: `---\narch_guard_review: "forged"\n---\n\nbody\n`,
    });
    expect(create.isError || create.parsed?.ok === false).toBe(true);
    expect(create.text).toContain("arch_guard_review");
    expect(fs.existsSync(createdPath)).toBe(false);

    writeStory({ targetFiles: guardTarget });
    const notePath = path.join(root, "notes", `${STORY}.md`);
    const before = fs.readFileSync(notePath, "utf8");
    const edit = await callTool("dendron_edit_note", {
      filename: STORY,
      patches: [{ search: 'phase: "ready"', replace: 'phase: "ready"\narch_guard_review: "forged"' }],
    });
    expect(edit.isError || edit.parsed?.ok === false).toBe(true);
    expect(edit.text).toContain("arch_guard_review");
    expect(fs.readFileSync(notePath, "utf8")).toBe(before);
  });

  it("dendron_create_note refuses every ARCH-reserved field in content frontmatter and writes nothing", async () => {
    const fields = [...ARCH_RESERVED_FIELDS];
    expect(fields).toContain("arch_guard_review");
    expect(fields).toContain("arch_verdict");
    const results = [];
    for (const field of fields) {
      const filename = `backlog.feat.reserved-${field.replace(/_/g, "-")}`;
      const res = await callTool("dendron_create_note", {
        filename,
        title: "Reserved",
        content: `---\n${field}: "x"\n---\n\nbody\n`,
      });
      results.push({ field, refused: res.isError || res.parsed?.ok === false, named: res.text.includes(field), written: fs.existsSync(path.join(root, "notes", `${filename}.md`)) });
    }
    expect(results.filter((r) => !r.refused || !r.named || r.written)).toEqual([]);
    // Positive control: the same call with no reserved field writes the note.
    const ok = await callTool("dendron_create_note", { filename: "backlog.feat.reserved-control", title: "Control", content: "---\nstatus: \"x\"\n---\n\nbody\n" });
    expect(ok.isError).toBe(false);
    expect(fs.existsSync(path.join(root, "notes", "backlog.feat.reserved-control.md"))).toBe(true);
  });

  it("a missing note and an invalid arch_round give the same response with a guard target, a non-guard target and no targetFiles", async () => {
    const variants = [{ targetFiles: guardTarget }, { targetFiles: ["src/fixture.js"] }, { targetFiles: [] }];
    // A missing note keeps today's thrown McpError (AC40: GI-TR7 and GV-TR9 pass unchanged), so the same
    // response is asserted on the thrown error: one code and one message, whatever the other story targets.
    const missing = [];
    for (const v of variants) {
      writeStory(v);
      const err = await callVerdict({ projectId: "p", storyId: "backlog.feat.no-such-story", findings: [] }).then(
        (res) => ({ resolved: res }),
        (e) => ({ code: e?.code, message: String(e?.message ?? e) }),
      );
      missing.push(err);
    }
    expect(missing[0].resolved).toBeUndefined();
    expect(missing[0].code).toBe(-32602);
    expect(missing[0].message).toContain("Note not found");
    expect(missing[1]).toEqual(missing[0]);
    expect(missing[2]).toEqual(missing[0]);
    const invalid = [];
    for (const v of variants) {
      writeStory({ ...v, arch_round: "banana" });
      invalid.push(await callVerdict({ projectId: "p", storyId: STORY, findings: [] }));
    }
    expect(invalid[0].ok).toBe(false);
    expect(JSON.stringify(invalid[0])).toContain("arch_round");
    expect(invalid[1]).toEqual(invalid[0]);
    expect(invalid[2]).toEqual(invalid[0]);
    // Nothing in either response reveals whether a target is a guard file.
    for (const r of [...missing, ...invalid]) {
      const text = JSON.stringify(r);
      expect(text).not.toContain(GUARD_FILE);
      expect(text).not.toMatch(/guard/i);
    }
  });

  it("refuses an rks-owned file in a child project whatever the review", async () => {
    const child = makeTempDir("arch-verdict-child");
    const prev = process.env.ROUTEKIT_PROJECT_ROOT;
    try {
      fs.mkdirSync(path.join(child, "notes"), { recursive: true });
      fs.mkdirSync(path.join(child, ".rks", "prompts"), { recursive: true });
      fs.writeFileSync(path.join(child, ".rks", "project.json"), JSON.stringify({ id: "child-fixture" }));
      fs.writeFileSync(path.join(child, GUARD_FILE), `# Fixture guard\n\n${TODAY}\n`);
      expect(fs.existsSync(path.join(child, MARKER))).toBe(false);
      fs.writeFileSync(
        path.join(child, "notes", `${STORY}.md`),
        `---\nid: "${STORY}"\ntitle: "Fixture"\ncreated: 1\nupdated: 2\nphase: "ready"\ntargetFiles:\n  - ${JSON.stringify(guardTarget[0])}\n---\n\n## Problem\nbody\n`,
      );
      process.env.ROUTEKIT_PROJECT_ROOT = child;
      const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [entry({ result: "kept" })] });
      expect(res.verdict).toBe("needs-revision");
      expect(issueFor(res, "guard_change_in_child")?.file).toBe(GUARD_FILE);
      const fm = parseFrontmatter(fs.readFileSync(path.join(child, "notes", `${STORY}.md`), "utf8")).data;
      expect(fm.phase).toBe("ready");
    } finally {
      process.env.ROUTEKIT_PROJECT_ROOT = prev;
      fs.rmSync(child, { recursive: true, force: true });
    }
  });

  it("a multi-line quote with braces, quotes and backslashes round-trips through arch_guard_review byte for byte", async () => {
    const quote = [
      `const rule = { "deny": 'all', note: "a: b" };`,
      String.raw`const re = /\.rks\\x/;`,
      `if (!allowed) { refuse('no: "x"'); }`,
    ].join("\n");
    const file = ".rks/prompts/round-trip.md";
    fs.writeFileSync(path.join(root, file), `// header\n${quote}\n// footer\n`);
    writeStory({ targetFiles: [{ path: file, op: "edit" }] });
    await callVerdict({ projectId: "p", storyId: STORY, findings: [], guardReview: [{ file, today: quote, after: "The rule stays.", result: "kept" }] });
    const fm = readFm();
    expect(fm.id).toBe(STORY);
    expect(fm.arch_guard_review).toBeDefined();
    const { entries } = readGuardReview(root, STORY);
    expect(entries).toHaveLength(1);
    expect(entries[0].file).toBe(file);
    expect(entries[0].today).toBe(quote);
    expect(entries[0].result).toBe("kept");
  });
});

describe("rks_arch_verdict — plan-ready create gate passes (current behaviour preserved)", () => {
  it("control: an authorable block in the same ### section approves and advances the phase", async () => {
    writeStory({ targetFiles: [createTarget()] }, CONTROL_BODY);
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("approved");
    expect(res.gateIssues).toEqual([]);
    expect(readFm().phase).toBe("arch-approved");
  });

  it("gateIssues is present and empty on the control fixture and on a fixture with no targetFiles", async () => {
    writeStory({ targetFiles: [createTarget()] }, CONTROL_BODY);
    const control = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(control.gateIssues).toEqual([]);

    writeStory();
    const none = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(none.gateIssues).toEqual([]);
    expect(none.verdict).toBe("approved");
    expect(none.findingsCount).toBe(0);
  });

  it("findingsCount is unchanged without gate issues: two round-1 findings write 2, [] writes 0", async () => {
    writeStory();
    const two = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs"), F(2, "b.mjs")] });
    expect(two.gateIssues).toEqual([]);
    expect(String(readFm().arch_findings_count)).toBe("2");

    writeStory();
    const zero = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(zero.gateIssues).toEqual([]);
    expect(String(readFm().arch_findings_count)).toBe("0");
  });

  // backlog.fix.anchor-only-edit-story-reaches-build: existing edit targets with no block approve no change, so the gate
  // refuses each as anchor_only_edit_target whatever the findings.
  it("three edit targets on existing paths with no block are refused as anchor_only_edit_target", async () => {
    const paths = ["src/multi/a.mjs", "src/multi/b.mjs", "src/multi/c.mjs"];
    paths.forEach(touch);
    writeStory({ targetFiles: paths.map(editTarget) });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("needs-revision");
    expect(res.gateIssues.filter((i) => i.check === "anchor_only_edit_target").map((i) => i.file).sort()).toEqual(paths);
  });

  it("multi_file_blocked alone does not block: three edit targets on existing paths approve", async () => {
    const paths = ["src/multi/a.mjs", "src/multi/b.mjs", "src/multi/c.mjs"];
    paths.forEach(touch);
    // Each target carries a real change, so only multi_file_blocked remains.
    const blocks = paths.flatMap((p) => [`### ${p}`, "@@SEARCH", "export const existing = 1;", "@@REPLACE", "export const existing = 2;", "@@END", ""]);
    writeStory({ targetFiles: paths.map(editTarget) }, ["## Problem", "body", "", ...blocks].join("\n"));
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("approved");
    expect(res.findingsCount).toBe(0);
    expect(res.gateIssues).toEqual([]);
  });

  it("scope negative control: a stale op:edit path (plan_ready stale_target_path) still approves", async () => {
    const stale = "src/scope/missing-edit.mjs";
    expect(fs.existsSync(path.join(root, stale))).toBe(false);
    writeStory({ targetFiles: [editTarget(stale)] });
    // Positive control: plan_ready DOES report this fixture, just not with the gated check.
    const pr = await runPlanReadyTool({ projectId: "p", problemId: STORY, projectRoot: root });
    expect(pr.issues.map((i) => i.check)).toContain("stale_target_path");
    expect(pr.issues.map((i) => i.check)).not.toContain("create_target_no_authorable_block");

    writeStory({ targetFiles: [editTarget(stale)] });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("approved");
    expect(res.gateIssues).toEqual([]);
  });
});

// backlog.fix.plan-ready-static-analysis-on-authored-test-blocks — the ARCH gate also runs
// plan_ready's create_test_block_static_analysis predicate on an authored test-file create block.
const TEST_BLOCK_PATH = "tests/unit/gate-x.test.mjs";
const testBlockBody = (blockLines) => [
  "## Problem", "body", "", "### Create directive", "",
  "// CREATE" + " FILE: " + TEST_BLOCK_PATH,
  "`" + "`" + "`js", ...blockLines, "`" + "`" + "`", "",
].join("\n");
const LOOP_ONLY_TEST = [
  'import { it, expect } from "vitest";',
  'it("every value is positive", () => {',
  "  for (const v of [1, 2, 3]) {",
  "    expect(v).toBeGreaterThan(0);",
  "  }",
  "});",
];
const COLLECTED_TEST = [
  'import { it, expect } from "vitest";',
  'it("every value is positive", () => {',
  "  const bad = [];",
  "  for (const v of [1, 2, 3]) {",
  "    if (v <= 0) bad.push(v);",
  "  }",
  "  expect(bad).toEqual([]);",
  "});",
];

describe("rks_arch_verdict — plan-ready test-block static-analysis gate", () => {
  it("refuses approval on an authored test block that fails static analysis and reports it in gateIssues", async () => {
    expect(fs.existsSync(path.join(root, TEST_BLOCK_PATH))).toBe(false);
    writeStory({ targetFiles: [createTarget(TEST_BLOCK_PATH)] }, testBlockBody(LOOP_ONLY_TEST));
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(readFm().phase).toBe("ready");
    const entry = res.gateIssues.find((g) => g.check === "create_test_block_static_analysis");
    expect(entry?.file).toBe(TEST_BLOCK_PATH);
    expect(Object.keys(entry || {}).sort()).toEqual(["check", "file", "suggestion"]);
  });

  it("never ledgers the test-block gate issue: blocking, deferred, arch_ledger and arch_deferred stay empty", async () => {
    writeStory({ targetFiles: [createTarget(TEST_BLOCK_PATH)] }, testBlockBody(LOOP_ONLY_TEST));
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.gateIssues.map((g) => g.check)).toContain("create_test_block_static_analysis");
    expect(res.blocking).toEqual([]);
    expect(res.deferred).toEqual([]);
    const fm = readFm();
    expect(fm.arch_ledger ?? []).toEqual([]);
    expect(fm.arch_deferred ?? []).toEqual([]);
  });

  it("control: the assertion on a collected array after the loop approves with empty gateIssues", async () => {
    writeStory({ targetFiles: [createTarget(TEST_BLOCK_PATH)] }, testBlockBody(COLLECTED_TEST));
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("approved");
    expect(res.gateIssues).toEqual([]);
    expect(readFm().phase).toBe("arch-approved");
  });

  it("the advertised description names create_test_block_static_analysis and no longer says no other plan_ready check affects the verdict", async () => {
    const tool = await listArchVerdictTool();
    expect(tool.description).toContain("create_test_block_static_analysis");
    expect(tool.description).toContain("create_target_no_authorable_block");
    expect(tool.description).not.toContain("No other plan_ready check affects the verdict.");
  });
});

describe("rks_arch_verdict — parity with rks_plan_ready", () => {
  it("classifies the reported-case fixture identically to runPlanReadyTool", async () => {
    writeReportedCase();
    const pr = await runPlanReadyTool({ projectId: "p", problemId: STORY, projectRoot: root });
    const planReadyFiles = pr.issues
      .filter((i) => i.check === "create_target_no_authorable_block")
      .map((i) => i.file)
      .sort();
    expect(planReadyFiles.length).toBeGreaterThan(0);

    writeReportedCase();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.gateIssues.map((g) => g.file).sort()).toEqual(planReadyFiles);
  });
});

describe("the create-target predicate is shared, not duplicated", () => {
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const planReadySrc = fs.readFileSync(path.join(repo, "packages/mcp-rks/src/server/plan-ready.mjs"), "utf8");
  const serverSrc = readServerSurfaceSource();

  it("plan-ready.mjs exports the predicate and runPlanReadyTool uses it", async () => {
    const mod = await import("../../packages/mcp-rks/src/server/plan-ready.mjs");
    expect(typeof mod.createTargetNoAuthorableBlockIssue).toBe("function");
    expect(typeof mod.findCreateTargetNoAuthorableBlockIssues).toBe("function");
    const runBody = planReadySrc.slice(planReadySrc.indexOf("export async function runPlanReadyTool("));
    // backlog.fix.create-directive-binds-only-same-section: the predicate now also receives the
    // body and the declared-create set, so it can name the actual misplacement.
    expect(runBody).toContain("createTargetNoAuthorableBlockIssue(createFileBlocks, target, { body, declaredCreatePaths: fmCreateFiles })");
    // The check name is raised in exactly one place: the shared predicate.
    expect(planReadySrc.match(/check: "create_target_no_authorable_block"/g)).toHaveLength(1);
  });

  it("server.mjs imports it from ./server/plan-ready.mjs and does not re-implement it", () => {
    expect(serverSrc).toMatch(
      /import\s*\{[^}]*\bfindCreateTargetNoAuthorableBlockIssues\b[^}]*\}\s*from\s*"\.\/server\/plan-ready\.mjs"/,
    );
    expect(serverSrc).not.toMatch(/\bextractCreateFileBlocks\s*\(/);
    expect(serverSrc).not.toMatch(/\bisSynthesizedBody\s*\(/);
  });
});

// ── backlog.fix.arch-verdict-never-retracts-arch-approved ────────────────────
//
// The handler promoted on approved and had no converse: a rebased needs-revision on an
// arch-approved story left phase arch-approved beside arch_verdict needs-revision.
// Retraction is arch-approved -> ready ONLY. draft/ready keep their phase, and the
// mid-build phases planned / executing / executed are deliberately not demoted.

function notePathFor() {
  return path.join(root, "notes", `${STORY}.md`);
}

function amendBody(extra = "\n## New Section\n\nMaterial change.\n") {
  const p = notePathFor();
  fs.writeFileSync(p, fs.readFileSync(p, "utf8") + extra);
}

describe("rks_arch_verdict — a needs-revision verdict retracts arch-approved", () => {
  it("the retraction call returns ok true, no read_back_mismatch, and phase ready matching disk", async () => {
    const approved = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(approved.phase).toBe("arch-approved");
    amendBody();

    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(4, "srv.mjs")] });
    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.mismatches).toBeUndefined();
    expect(res.verdict).toBe("needs-revision");
    expect(res.phase).toBe("ready");
    expect(res.phase).toBe(readFm().phase);
  });

  it("retracts when needs-revision comes ONLY from the plan-ready create gate", async () => {
    const approved = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(approved.verdict).toBe("approved");
    expect(readFm().phase).toBe("arch-approved");

    // Amend: add an op:create target with no authorable block, keeping every other field.
    const { id: _id, ...rest } = readFm();
    expect(fs.existsSync(path.join(root, CREATE_PATH))).toBe(false);
    writeStory({ ...rest, targetFiles: [createTarget()] });

    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(res.gateIssues.length).toBeGreaterThan(0);
    expect(res.blocking).toEqual([]);
    expect(readFm().phase).toBe("ready");
    expect(res.phase).toBe("ready");
  });

  it("leaves a draft story at draft on needs-revision", async () => {
    writeStory({ phase: "draft" });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    expect(readFm().phase).toBe("draft");
    expect(res.phase).toBe("draft");
  });

  it("leaves a ready story at ready on needs-revision", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(res.ok).toBe(true);
    expect(readFm().phase).toBe("ready");
    expect(res.phase).toBe("ready");
  });

  it.each(["planned", "executing", "executed"])(
    "does NOT demote a story at phase %s on needs-revision",
    async (phase) => {
      writeStory({ phase });
      const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
      expect(res.ok).toBe(true);
      expect(res.error).toBeUndefined();
      expect(res.verdict).toBe("needs-revision");
      expect(readFm().phase).toBe(phase);
      expect(res.phase).toBe(phase);
    },
  );

  it("promotion is unchanged: a first approved verdict on a ready story sets arch-approved", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(true);
    expect(res.phase).toBe("arch-approved");
    expect(readFm().phase).toBe("arch-approved");
  });

  it("promotion is unchanged: the capped ARCH_MAX_ROUNDS approval sets arch-approved", async () => {
    writeStory({ arch_round: String(ARCH_MAX_ROUNDS - 1), arch_ledger: [findingKey(F(1, "a.mjs"))] });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(res.capped).toBe(true);
    expect(res.verdict).toBe("approved");
    expect(readFm().phase).toBe("arch-approved");
  });

  it("re-approval after retraction returns the story to arch-approved", async () => {
    await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    amendBody();
    const retracted = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(4, "srv.mjs")] });
    expect(retracted.verdict).toBe("needs-revision");
    expect(readFm().phase).toBe("ready");

    const reapproved = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(reapproved.ok).toBe(true);
    expect(reapproved.verdict).toBe("approved");
    expect(readFm().phase).toBe("arch-approved");
    expect(reapproved.phase).toBe("arch-approved");
  });
});

// ── backlog.fix.arch-verdict-refuses-qa-incomplete-story ─────────────────────
//
// rks_arch_verdict never records approved for a story QA has not finished: one at phase draft, or
// one whose body has a line reading `## QA Progress`. The refusal is an early return before the
// write, so the note stays byte-identical. A needs-revision verdict is recorded as before.

describe("rks_arch_verdict — refuses approved for a story QA has not finished", () => {
  const QA_ISOLATED_ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
  const QA_PROGRESS_SECTION = "\n## QA Progress\n\nPass 1 of 2: witness tests remain.\n";
  const QA_PROGRESS_BODY = `## Problem\nbody\n${QA_PROGRESS_SECTION}`;
  let savedQaEnv;
  let qaHome;
  const noteBytes = () => fs.readFileSync(notePathFor());

  // The guardrails-off story gate exactly as rks_guardrails_off feeds it (guardrails-audit.mjs).
  async function storyGateNow() {
    const { classifyStoryGate } = await import("../../packages/mcp-rks/src/server/guardrails-audit.mjs");
    const parsed = parseFrontmatter(fs.readFileSync(notePathFor(), "utf8"));
    return classifyStoryGate({
      problemId: STORY,
      notePath: notePathFor(),
      noteExists: true,
      phase: parsed.data.phase ?? null,
      archVerdict: parsed.data.arch_verdict ?? null,
      archSubject: parsed.data.arch_subject ?? null,
      archSubjectVersion: parsed.data.arch_subject_version ?? null,
      currentSubject: noteSubjectDigest(parsed),
      legacySubject: noteLegacySubjectDigest(parsed),
      preCarveOutSubject: notePreCarveOutSubjectDigest(parsed),
      v1Subject: noteV1SubjectDigest(parsed),
      branch: "staging",
    });
  }

  beforeAll(() => {
    savedQaEnv = Object.fromEntries(QA_ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
    qaHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-arch-qa-incomplete-home-"));
    process.env.HOME = qaHome;
    process.env.USERPROFILE = qaHome;
    process.env.XDG_CONFIG_HOME = path.join(qaHome, ".config");
  });

  afterAll(() => {
    for (const k of QA_ISOLATED_ENV_KEYS) {
      if (savedQaEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedQaEnv[k];
    }
    fs.rmSync(qaHome, { recursive: true, force: true });
  });

  it("AC1 refuses a draft story with no findings as story_not_qa_complete (phase_draft) and leaves the note byte-identical", async () => {
    writeStory({ phase: "draft" });
    const before = noteBytes();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("story_not_qa_complete");
    expect(res.reasons).toEqual(["phase_draft"]);
    expect(res.storyId).toBe(STORY);
    expect(res.phase).toBe("draft");
    expect(noteBytes().equals(before)).toBe(true);
    const fm = readFm();
    expect(fm.phase).toBe("draft");
    expect(Object.keys(fm).filter((k) => k.startsWith("arch_"))).toEqual([]);
    expect(fm.updated).toBe(2);
  });

  it("AC2 refuses a draft story at the round cap, where the computed verdict is approved, and leaves the note byte-identical", async () => {
    const capFm = { arch_round: String(ARCH_MAX_ROUNDS - 1), arch_ledger: [findingKey(F(1, "a.mjs"))] };
    // Control: the same cap fixture at phase ready reaches the capped approval.
    writeStory({ ...capFm, phase: "ready" });
    const control = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect([control.capped, control.verdict]).toEqual([true, "approved"]);

    writeStory({ ...capFm, phase: "draft" });
    const before = noteBytes();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("story_not_qa_complete");
    expect(res.reasons).toEqual(["phase_draft"]);
    expect(noteBytes().equals(before)).toBe(true);
    expect(readFm().phase).toBe("draft");
    expect(String(readFm().arch_round)).toBe(String(ARCH_MAX_ROUNDS - 1));
  });

  it("AC3 refuses a ready story whose body has a ## QA Progress line (qa_progress_section) and leaves the note byte-identical", async () => {
    writeStory({}, QA_PROGRESS_BODY);
    const before = noteBytes();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("story_not_qa_complete");
    expect(res.reasons).toEqual(["qa_progress_section"]);
    expect(res.phase).toBe("ready");
    expect(noteBytes().equals(before)).toBe(true);
    expect(readFm().phase).toBe("ready");
  });

  it("AC3 refuses an arch-approved story whose body gained a ## QA Progress line; its phase stays arch-approved and nothing is written", async () => {
    const approved = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(approved.verdict).toBe("approved");
    amendBody(QA_PROGRESS_SECTION);
    const before = noteBytes();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("story_not_qa_complete");
    expect(res.reasons).toEqual(["qa_progress_section"]);
    expect(res.phase).toBe("arch-approved");
    expect(noteBytes().equals(before)).toBe(true);
    expect(readFm().phase).toBe("arch-approved");
  });

  it("AC4 refuses a draft story with a ## QA Progress line with both reasons", async () => {
    writeStory({ phase: "draft" }, QA_PROGRESS_BODY);
    const before = noteBytes();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("story_not_qa_complete");
    expect(res.reasons).toEqual(["phase_draft", "qa_progress_section"]);
    expect(noteBytes().equals(before)).toBe(true);
  });

  it("AC5 still approves a ready story and an amended arch-approved story with no ## QA Progress line", async () => {
    const first = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect([first.ok, first.verdict, first.phase]).toEqual([true, "approved", "arch-approved"]);
    amendBody();
    const rereview = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(rereview.ok).toBe(true);
    expect(rereview.error).toBeUndefined();
    expect(rereview.verdict).toBe("approved");
    expect(rereview.phase).toBe("arch-approved");
    expect(readFm().phase).toBe("arch-approved");
  });

  it("AC6 records needs-revision on a draft story and retracts an arch-approved story with a ## QA Progress line to ready", async () => {
    writeStory({ phase: "draft" });
    const draftRes = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect([draftRes.ok, draftRes.verdict, draftRes.phase]).toEqual([true, "needs-revision", "draft"]);
    expect(readFm().phase).toBe("draft");

    writeStory();
    const approved = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(approved.phase).toBe("arch-approved");
    amendBody(QA_PROGRESS_SECTION);
    const retracted = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(4, "srv.mjs")] });
    expect(retracted.ok).toBe(true);
    expect(retracted.error).toBeUndefined();
    expect(retracted.verdict).toBe("needs-revision");
    expect(retracted.phase).toBe("ready");
    expect(readFm().phase).toBe("ready");
  });

  it("AC7 only a line reading ## QA Progress, optionally followed by spaces or tabs, triggers qa_progress_section", async () => {
    writeStory({}, "## Problem\nThis sentence mentions ## QA Progress but is not a heading line.\n");
    const inSentence = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    writeStory({}, "## Problem\nbody\n\n### QA Progress\n\nA level-3 heading.\n");
    const levelThree = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    writeStory({}, "## Problem\nbody\n\n## QA Progress \t\n\nTrailing space and tab.\n");
    const trailing = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect([inSentence.verdict, inSentence.phase]).toEqual(["approved", "arch-approved"]);
    expect([levelThree.verdict, levelThree.phase]).toEqual(["approved", "arch-approved"]);
    expect(trailing.ok).toBe(false);
    expect(trailing.error).toBe("story_not_qa_complete");
    expect(trailing.reasons).toEqual(["qa_progress_section"]);
  });

  it("AC8 TOOL_DESCRIPTION names story_not_qa_complete, phase_draft and qa_progress_section, and the registered description equals it", async () => {
    const { TOOL_DESCRIPTION } = await import("../../packages/mcp-rks/src/workflow/arch-verdict.mjs");
    expect(TOOL_DESCRIPTION).toContain("story_not_qa_complete");
    expect(TOOL_DESCRIPTION).toContain("phase_draft");
    expect(TOOL_DESCRIPTION).toContain("qa_progress_section");
    const tool = await listArchVerdictTool();
    expect(tool.description).toBe(TOOL_DESCRIPTION);
  });

  it("an arch-approved story refused for a ## QA Progress line is still refused by the guardrails-off story gate with story_changed_since_arch", async () => {
    const approved = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(approved.verdict).toBe("approved");
    // Control: before the amendment the gate admits the approved story.
    const admitted = await storyGateNow();
    expect(admitted.ok).toBe(true);
    amendBody(QA_PROGRESS_SECTION);
    const refused = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(refused.error).toBe("story_not_qa_complete");
    const gate = await storyGateNow();
    expect(gate.ok).toBe(false);
    expect(gate.reason).toBe("story_changed_since_arch");
  });
});

describe("rks_arch_verdict — arch_subject is the shared helper's digest of the note on disk", () => {
  const parsedNow = () => parseFrontmatter(fs.readFileSync(notePathFor(), "utf8"));

  it("after approval, and still after an ## ARCH Guidance section is appended", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("approved");
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));

    amendBody("\n## ARCH Guidance\n\n**Verdict:** approved\n\nNo findings.\n");
    expect(fs.readFileSync(notePathFor(), "utf8")).toContain("## ARCH Guidance");
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
  });
});

// backlog.fix.arch-subject-digest-guidance-boundary-whitespace — an arch_subject recorded
// before the digest was canonicalized equals the LEGACY digest of the unchanged note. It
// is the same subject, not an amendment, and the handler records the canonical digest.
describe("rks_arch_verdict — an arch_subject equal to the legacy digest is not rebased", () => {
  const notePath = () => path.join(root, "notes", `${STORY}.md`);
  const parsedNow = () => parseFrontmatter(fs.readFileSync(notePath(), "utf8"));

  it("advances arch_round, keeps the ledger, and rewrites arch_subject to the canonical digest", async () => {
    const ledger = [findingKey(F(1, "a.mjs"))];
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision" });
    const legacy = noteLegacySubjectDigest(parsedNow());
    // The default fixture body ends in a newline, so the two digests differ.
    expect(legacy).not.toBe(noteSubjectDigest(parsedNow()));
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision", arch_subject: legacy });
    expect(noteLegacySubjectDigest(parsedNow())).toBe(legacy);

    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs"), F(9, "z.mjs")] });
    expect(res.rebased).toBe(false);
    expect(res.round).toBe(2);
    expect(String(readFm().arch_round)).toBe("2");
    expect(readFm().arch_ledger).toEqual(ledger);
    expect(readFm().arch_deferred).toEqual([findingKey(F(9, "z.mjs"))]);
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
    expect(readFm().arch_subject).not.toBe(legacy);
  });

  it("control: an arch_subject matching neither digest still rebases", async () => {
    writeStory({ arch_round: "1", arch_ledger: [findingKey(F(1, "a.mjs"))], arch_subject: "c".repeat(32) });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(res.rebased).toBe(true);
    expect(res.round).toBe(1);
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
  });
});

// backlog.fix.arch-subject-digest-excludes-refine-context-sections — an arch_subject recorded
// before refine-owned content was carved out of the digest equals the PRE-CARVE-OUT digest of the
// unchanged note. It is the same subject, not an amendment; the handler records only the new
// subjectDigest. A further content amendment still rebases.
describe("rks_arch_verdict — an arch_subject equal to the pre-carve-out digest is not rebased", () => {
  const notePath = () => path.join(root, "notes", `${STORY}.md`);
  const parsedNow = () => parseFrontmatter(fs.readFileSync(notePath(), "utf8"));
  const REFINED_BODY = [
    "## Problem",
    "body",
    "",
    "### Target: src/a.mjs",
    "",
    "Current source (use for search_replace patterns):",
    "",
    "```javascript",
    "export const a = 1;",
    "```",
    "",
    "<!-- rks:refine-anchor -->",
    "### src/a.mjs",
    "",
    "@@SEARCH",
    "export const a = 1;",
    "@@REPLACE",
    "export const a = 1;",
    "@@END",
    "",
    "## Refinement History (2026-10-13)",
    "- Injected code context from src/a.mjs",
    "",
  ].join("\n");

  it("advances arch_round, keeps the ledger, and records only the new subjectDigest", async () => {
    const ledger = [findingKey(F(1, "a.mjs"))];
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision" }, REFINED_BODY);
    const pre = notePreCarveOutSubjectDigest(parsedNow());
    expect(pre).not.toBe(noteSubjectDigest(parsedNow()));
    expect(pre).not.toBe(noteLegacySubjectDigest(parsedNow()));
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision", arch_subject: pre }, REFINED_BODY);
    expect(notePreCarveOutSubjectDigest(parsedNow())).toBe(pre);

    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs"), F(9, "z.mjs")] });
    expect(res.rebased).toBe(false);
    expect(res.round).toBe(2);
    expect(String(readFm().arch_round)).toBe("2");
    expect(readFm().arch_ledger).toEqual(ledger);
    expect(readFm().arch_deferred).toEqual([findingKey(F(9, "z.mjs"))]);
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
    expect(readFm().arch_subject).not.toBe(pre);
  });

  it("rebases after a further content amendment to the same refine-carrying note", async () => {
    const ledger = [findingKey(F(1, "a.mjs"))];
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision" }, REFINED_BODY);
    const pre = notePreCarveOutSubjectDigest(parsedNow());
    const amended = REFINED_BODY.replace("body", "amended body");
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision", arch_subject: pre }, amended);
    expect(notePreCarveOutSubjectDigest(parsedNow())).not.toBe(pre);

    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(res.rebased).toBe(true);
    expect(res.round).toBe(1);
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
  });
});

// backlog.fix.authored-edit-blocks-overlap-unchecked-before-build — rks_arch_verdict refuses approval
// while two of the story's authored edit blocks overlap on one file (authored_blocks_overlap), the
// overlap rks_plan_review refuses as overlapping_edit_regions. Block markers are built by
// concatenation, so this file holds no literal block directive.
const OVL_FILE = "src/overlap-fixture.mjs";
const OVL_CONTENT = ["const alpha = 1;", "const bravo = 2;", "const charlie = 3;", "const delta = 4;", "const echo = 5;", ""].join("\n");
const OVL_AT = "@@";

function ovlBlock(search, replace) {
  return ["### " + OVL_FILE, "", OVL_AT + "SEARCH", search, OVL_AT + "REPLACE", replace, OVL_AT + "END", ""].join("\n");
}

const OVL_OVERLAP_BODY = [
  "## Problem",
  "body",
  "",
  ovlBlock("const alpha = 1;\nconst bravo = 2;", "const alpha = 10;\nconst bravo = 20;"),
  ovlBlock("const bravo = 2;\nconst charlie = 3;", "const bravo = 2;\nconst charlie = 30;"),
].join("\n");
const OVL_ADJACENT_BODY = [
  "## Problem",
  "body",
  "",
  ovlBlock("const alpha = 1;\nconst bravo = 2;", "const alpha = 10;\nconst bravo = 20;"),
  ovlBlock("const charlie = 3;\nconst delta = 4;", "const charlie = 30;\nconst delta = 40;"),
].join("\n");
const OVL_DISJOINT_BODY = [
  "## Problem",
  "body",
  "",
  ovlBlock("const alpha = 1;", "const alpha = 10;"),
  ovlBlock("const delta = 4;", "const delta = 40;"),
].join("\n");

function writeOvlStory(body) {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, OVL_FILE), OVL_CONTENT);
  writeStory({ targetFiles: [{ path: OVL_FILE, op: "edit" }] }, body);
}

const ovlEntries = (res) => (res.gateIssues || []).filter((g) => g.check === "authored_blocks_overlap");

describe("rks_arch_verdict — authored-blocks overlap gate", () => {
  it("overlapping authored blocks refuse approval with an authored_blocks_overlap gate issue that is never ledgered", async () => {
    writeOvlStory(OVL_OVERLAP_BODY);
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const entries = ovlEntries(res);
    expect(res.verdict).toBe("needs-revision");
    expect(entries.map((g) => g.file)).toEqual([OVL_FILE]);
    expect(Object.keys(entries[0] || {}).sort()).toEqual(["check", "file", "suggestion"]);
    expect(res.findingsCount).toBe(res.gateIssues.length);
    const fm = readFm();
    expect(fm.phase).not.toBe("arch-approved");
    expect((fm.arch_ledger ?? []).filter((k) => String(k).includes("authored_blocks_overlap"))).toEqual([]);
    expect((fm.arch_deferred ?? []).filter((k) => String(k).includes("authored_blocks_overlap"))).toEqual([]);
  });

  it("plan_ready, rks_arch_verdict and checkOverlappingEditRegions name the same overlapping files", async () => {
    const { checkOverlappingEditRegions } = await import("../../packages/mcp-rks/src/server/plan-quality.mjs");
    const { extractExplicitEdits } = await import("../../packages/mcp-rks/src/llm/reviewer.mjs");
    writeOvlStory(OVL_OVERLAP_BODY);
    const pr = await runPlanReadyTool({ projectId: "p", problemId: STORY, projectRoot: root });
    const planReadyFiles = [...new Set(pr.issues.filter((i) => i.check === "authored_blocks_overlap").map((i) => i.file))].sort();
    const edits = extractExplicitEdits(OVL_OVERLAP_BODY, root, [OVL_FILE]).filter(
      (e) => typeof e?.file === "string" && typeof e?.search === "string" && typeof e?.replace === "string",
    );
    const plan = {
      steps: edits.map((e, i) => ({ action: "search_replace", path: e.file, order: i + 1, title: `Block ${i + 1}`, edits: [{ search: e.search, replace: e.replace }] })),
    };
    const reviewFiles = [...new Set(checkOverlappingEditRegions(plan, root).filter((i) => i.check === "overlapping_edit_regions").map((i) => i.file))].sort();
    writeOvlStory(OVL_OVERLAP_BODY);
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const archFiles = [...new Set(ovlEntries(res).map((g) => g.file))].sort();
    expect(edits).toHaveLength(2);
    expect(planReadyFiles).toEqual([OVL_FILE]);
    expect(archFiles).toEqual(planReadyFiles);
    expect(reviewFiles).toEqual(planReadyFiles);
  });

  it("adjacent or disjoint authored blocks raise no authored_blocks_overlap gate issue", async () => {
    writeOvlStory(OVL_ADJACENT_BODY);
    const adjacent = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    writeOvlStory(OVL_DISJOINT_BODY);
    const disjoint = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(Array.isArray(adjacent.gateIssues)).toBe(true);
    expect(Array.isArray(disjoint.gateIssues)).toBe(true);
    expect(ovlEntries(adjacent)).toEqual([]);
    expect(ovlEntries(disjoint)).toEqual([]);
  });
});

// backlog.fix.identity-anchor-gate-verdicts-disagree — rks_arch_verdict refuses approval while an identity
// block (SEARCH equal to REPLACE) labelled with an op:edit target is overlapped by no block for that file
// whose REPLACE differs (anchored_location_unedited), the rule rks_plan_review applies. Block markers and
// headings are built by concatenation, so this file holds no literal block directive.
const IA_FILE = "src/identity-anchor-fixture.mjs";
const IA_ANCHOR = "export function identityAnchorTarget() {";
const IA_REAL = "const iaUnrelated = 5;";
const IA_CONTENT = [IA_ANCHOR, "  return 1;", "}", IA_REAL, ""].join("\n");
const IA_AT = "@@";
const IA_ALU = "anchored_location_unedited";
const IA_MARKER = "<!-- rks:refine-anchor -->";

function iaBlock(search, replace) {
  return ["#" + "## " + IA_FILE, "", IA_AT + "SEARCH", search, IA_AT + "REPLACE", replace, IA_AT + "END", ""].join("\n");
}

const IA_REAL_BLOCK = iaBlock(IA_REAL, "const iaUnrelated = 6;");
const IA_OBSERVED_BODY = ["## Problem", "body", "", iaBlock(IA_ANCHOR, IA_ANCHOR)].join("\n");
const IA_RESIDUE_BODY = ["## Problem", "body", "", IA_REAL_BLOCK, iaBlock(IA_ANCHOR, IA_ANCHOR)].join("\n");
const IA_REAL_ONLY_BODY = ["## Problem", "body", "", IA_REAL_BLOCK].join("\n");
const IA_MARKED_BODY = ["## Problem", "body", "", IA_MARKER, iaBlock(IA_ANCHOR, IA_ANCHOR)].join("\n");

function writeIaStory(body, extraFm = {}) {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, IA_FILE), IA_CONTENT);
  writeStory({ targetFiles: [{ path: IA_FILE, op: "edit" }], ...extraFm }, body);
}

const iaPairs = (list) => [...new Set((list || []).filter((g) => g.check === IA_ALU).map((g) => `${g.check}|${g.file}`))].sort();

describe("rks_arch_verdict — identity-anchor gate", () => {
  const homeKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
  const prevHome = {};
  let tmpHome;
  beforeAll(() => {
    for (const k of homeKeys) prevHome[k] = process.env[k];
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rks-ia-gate-home-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
  });
  afterAll(() => {
    for (const k of homeKeys) {
      if (prevHome[k] === undefined) delete process.env[k];
      else process.env[k] = prevHome[k];
    }
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("the residue shape refuses with gateIssues anchored_location_unedited equal to runPlanReadyTool's (check, file)", async () => {
    writeIaStory(IA_RESIDUE_BODY);
    const pr = await runPlanReadyTool({ projectId: "p", problemId: STORY, projectRoot: root });
    writeIaStory(IA_RESIDUE_BODY);
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const entries = (res.gateIssues || []).filter((g) => g.check === IA_ALU);
    expect(res.verdict).toBe("needs-revision");
    expect(entries.map((g) => g.file)).toEqual([IA_FILE]);
    expect(Object.keys(entries[0] || {}).sort()).toEqual(["check", "file", "suggestion"]);
    expect(iaPairs(pr.issues)).toEqual([`${IA_ALU}|${IA_FILE}`]);
    expect(iaPairs(res.gateIssues)).toEqual(iaPairs(pr.issues));
    expect((res.gateIssues || []).map((g) => g.check)).toEqual([IA_ALU]);
  });

  it("the residue shape is refused needs-revision on disk at round 1 and at the cap, never arch-approved, and findingsCount counts the gate issue", async () => {
    writeIaStory(IA_REAL_ONLY_BODY);
    const control = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    writeIaStory(IA_RESIDUE_BODY);
    const first = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const firstFm = readFm();
    writeIaStory(IA_RESIDUE_BODY, { arch_round: String(ARCH_MAX_ROUNDS - 1) });
    const capped = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const cappedFm = readFm();
    expect(control.verdict).toBe("approved");
    expect([first.verdict, capped.verdict]).toEqual(["needs-revision", "needs-revision"]);
    expect(capped.round).toBe(ARCH_MAX_ROUNDS);
    expect(capped.capped).toBe(true);
    expect(iaPairs(first.gateIssues)).toEqual([`${IA_ALU}|${IA_FILE}`]);
    expect(iaPairs(capped.gateIssues)).toEqual([`${IA_ALU}|${IA_FILE}`]);
    expect([firstFm.arch_verdict, cappedFm.arch_verdict]).toEqual(["needs-revision", "needs-revision"]);
    expect([firstFm.phase, cappedFm.phase].filter((p) => p === "arch-approved")).toEqual([]);
    expect(first.gateIssues.length).toBeGreaterThan(0);
    expect(first.findingsCount).toBe(first.gateIssues.length);
    expect(capped.findingsCount).toBe(capped.gateIssues.length);
    expect([...(firstFm.arch_ledger ?? []), ...(cappedFm.arch_ledger ?? [])].filter((k) => String(k).includes(IA_ALU))).toEqual([]);
  });

  it("a refine-marked identity anchor as the target's only block is refused as anchor_only_edit_target and never as anchored_location_unedited", async () => {
    writeIaStory(IA_OBSERVED_BODY);
    const unmarked = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    writeIaStory(IA_MARKED_BODY);
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const aoe = (res.gateIssues || []).filter((g) => g.check === "anchor_only_edit_target");
    expect(iaPairs(unmarked.gateIssues)).toEqual([`${IA_ALU}|${IA_FILE}`]);
    expect(res.verdict).toBe("needs-revision");
    expect(res.gateIssues).not.toEqual([]);
    expect(aoe.map((g) => g.file)).toEqual([IA_FILE]);
    expect(Object.keys(aoe[0] || {}).sort()).toEqual(["check", "file", "suggestion"]);
    expect(iaPairs(res.gateIssues)).toEqual([]);
    expect(readFm().phase).not.toBe("arch-approved");
  });

  it("readPlanReadyGate, which rks_test_block_check runs, reports the residue shape as rks_arch_verdict does, and both descriptions name the check", async () => {
    const { readPlanReadyGate } = await import("../../packages/mcp-rks/src/server/handlers/governance.mjs");
    writeIaStory(IA_RESIDUE_BODY);
    const gate = readPlanReadyGate({ projectRoot: root, notePath: path.join(root, "notes", `${STORY}.md`) });
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    let blockCheckDescription = "";
    try {
      const { tools } = await client.listTools();
      blockCheckDescription = (tools.find((t) => t.name === "rks_test_block_check") || {}).description || "";
    } finally {
      await client.close();
    }
    const archTool = await listArchVerdictTool();
    expect(iaPairs(gate.gateIssues)).toEqual([`${IA_ALU}|${IA_FILE}`]);
    expect(iaPairs(gate.issues)).toEqual([`${IA_ALU}|${IA_FILE}`]);
    expect(iaPairs(res.gateIssues)).toEqual(iaPairs(gate.gateIssues));
    expect(blockCheckDescription).toContain(IA_ALU);
    expect(archTool.description).toContain(IA_ALU);
  });
});

// backlog.fix.arch-subject-digest-whitespace-robust — fingerprint versioning through the real
// handler. writeStory leaves a blank line after the frontmatter, so the version-1 and version-2
// digests of every fixture here differ.
describe("rks_arch_verdict — arch_subject_version", () => {
  const notePath = () => path.join(root, "notes", `${STORY}.md`);
  const parsedNow = () => parseFrontmatter(fs.readFileSync(notePath(), "utf8"));

  it("an approved verdict writes arch_subject_version 2 beside arch_subject and reports subjectVersion 2", async () => {
    expect(parsedNow().content.startsWith("\n")).toBe(true);
    expect(readFm().arch_subject_version).toBeUndefined();
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [] });
    expect(res.verdict).toBe("approved");
    expect(res.ok).not.toBe(false);
    expect(res.mismatches).toBeUndefined();
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
    expect(readFm().arch_subject_version).toBe("2");
    expect(fs.readFileSync(notePath(), "utf8")).toMatch(/^arch_subject_version: "2"$/m);
    expect(res.subjectVersion).toBe(2);
  });

  it("a needs-revision verdict writes arch_subject_version 2 too", async () => {
    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs")] });
    expect(res.verdict).toBe("needs-revision");
    expect(res.mismatches).toBeUndefined();
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
    expect(readFm().arch_subject_version).toBe("2");
    expect(res.subjectVersion).toBe(2);
  });

  it("an unversioned arch_subject equal to noteV1SubjectDigest is not rebased and is re-recorded as version 2", async () => {
    const ledger = [findingKey(F(1, "a.mjs"))];
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision" });
    const v1 = noteV1SubjectDigest(parsedNow());
    expect(v1).not.toBe(noteSubjectDigest(parsedNow()));
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision", arch_subject: v1 });
    expect(readFm().arch_subject_version).toBeUndefined();

    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(1, "a.mjs"), F(9, "z.mjs")] });
    expect(res.rebased).toBe(false);
    expect(res.round).toBe(2);
    expect(String(readFm().arch_round)).toBe("2");
    expect(readFm().arch_ledger).toEqual(ledger);
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
    expect(readFm().arch_subject).not.toBe(v1);
    expect(readFm().arch_subject_version).toBe("2");
    expect(res.subjectVersion).toBe(2);
  });

  it("a version-2 arch_subject equal only to noteV1SubjectDigest is rebased to round 1", async () => {
    const ledger = [findingKey(F(1, "a.mjs"))];
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision" });
    const v1 = noteV1SubjectDigest(parsedNow());
    expect(v1).not.toBe(noteSubjectDigest(parsedNow()));
    writeStory({ arch_round: "1", arch_ledger: ledger, arch_verdict: "needs-revision", arch_subject: v1, arch_subject_version: "2" });
    expect(readFm().arch_subject_version).toBe("2");

    const res = await callVerdict({ projectId: "p", storyId: STORY, findings: [F(9, "z.mjs")] });
    expect(res.rebased).toBe(true);
    expect(res.round).toBe(1);
    expect(readFm().arch_subject).toBe(noteSubjectDigest(parsedNow()));
    expect(readFm().arch_subject_version).toBe("2");
  });
});
