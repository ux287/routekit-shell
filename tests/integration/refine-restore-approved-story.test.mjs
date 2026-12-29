/**
 * backlog.fix.restore-story-staled-by-refine
 * Temp git repo, real server over InMemoryTransport, no LLM.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeTempDir } from "../helpers/tmp.mjs";
import { provenanceTrailerLine } from "../../packages/mcp-rks/src/shared/commit-provenance.mjs";
import { REFINEMENT_TYPES, SUGGESTED_REFINEMENT_TYPES } from "../../packages/mcp-rks/src/server/refine.mjs";
import { runPlanReadyTool } from "../../packages/mcp-rks/src/server/plan-ready.mjs";

// commitAndEmbedNote embeds the note after the commit; keep the embedder out of this test.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

// backlog.fix.restore-merge-skip-requires-approved-ancestor: a pass-through child_process mock.
// Every call goes to the real module; only while failMergeBase is set does a spawnSync whose
// argument list contains "merge-base" answer status 128 (an unreadable ancestry check).
const childProcessFlags = vi.hoisted(() => ({ failMergeBase: false }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  const spawnSync = (...args) => {
    if (childProcessFlags.failMergeBase && Array.isArray(args[1]) && args[1].includes("merge-base")) {
      return { pid: 0, output: [null, "", ""], stdout: "", stderr: "", status: 128, signal: null };
    }
    return actual.spawnSync(...args);
  };
  return { ...actual, default: { ...(actual.default ?? actual), spawnSync }, spawnSync };
});

const STORY = "backlog.fix.fixture-story";
const UNAPPROVED = "backlog.fix.fixture-unapproved";
const PROJECT_ID = "restore-fixture";
const REFINE_TEXT = "REFINE-ONLY-TEXT-7f3a";
let root;
let refineTool; // tool= value read from a real rks_refine_apply commit in beforeEach

const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 15_000 });
const storyPath = () => path.join(root, "notes", `${STORY}.md`);
const plannerPath = () => path.join(root, "notes", `${STORY}.planner-note.md`);
const head = () => git(["rev-parse", "HEAD"]).trim();
const readOrNull = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
const hooksPath = () => {
  try { return git(["config", "--get", "core.hooksPath"]).trim(); } catch { return null; }
};

// backlog.fix.test-suite-takes-real-governor-tokens: every call runs with the token gate armed (NODE_ENV set to
// production, RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) under a temp HOME (HOME, USERPROFILE and
// XDG_CONFIG_HOME) and a temp project registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live
// projects/index.jsonl, and carries a real session issued in this process by createSession whose chain state
// admits the tool: rks_refine and rks_refine_apply a story session for the call's problemId at refining,
// rks_arch_verdict an open session. The env is restored, the temp HOME removed and the session ended after it.
const GATE_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_REGISTRY_PATH"];
async function call(name, args) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const { createSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
  const { tmpdir } = await import("node:os");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const { token } = name === "rks_arch_verdict"
    ? createSession({ projectId: PROJECT_ID, flowType: "open" })
    : createSession({ projectId: PROJECT_ID, problemId: args.problemId, initialState: "refining" });
  const prevGate = Object.fromEntries(GATE_KEYS.map((k) => [k, process.env[k]]));
  const gateHome = fs.mkdtempSync(path.join(tmpdir(), "refine-restore-gate-home-"));
  process.env.NODE_ENV = "production";
  delete process.env.RKS_TEST_MODE;
  delete process.env.RKS_SKIP_PREFLIGHT;
  process.env.HOME = gateHome;
  process.env.USERPROFILE = gateHome;
  process.env.XDG_CONFIG_HOME = path.join(gateHome, ".config");
  process.env.RKS_REGISTRY_PATH = path.join(gateHome, "registry.jsonl");
  try {
    const r = await client.callTool({ name, arguments: { ...args, _governorToken: token } });
    return JSON.parse(r?.content?.[0]?.text ?? "{}");
  } finally {
    for (const k of GATE_KEYS) {
      if (prevGate[k] === undefined) delete process.env[k];
      else process.env[k] = prevGate[k];
    }
    fs.rmSync(gateHome, { recursive: true, force: true });
    endSession(token);
    await client.close();
  }
}

// The story edits one existing file. By default its body carries a real @@SEARCH/@@REPLACE change
// for that file, so plan_ready can pass on the approved text.
const TARGET = "src/target.mjs";
const TARGET_SOURCE = "export function target() {\n  return 1;\n}\n";
const EDIT_BLOCK = ["### src/target.mjs", "", "@@SEARCH", "  return 1;", "@@REPLACE", "  return 2;", "@@END", ""];
// backlog.fix.anchor-only-edit-story-reaches-build: prose plus the target's real change in a plain fence. An existing edit
// target with no change is refused at every gate, so the stories ARCH approves here carry one. The fence keeps a markdown
// formatter from reflowing the block (the parser strips fence lines before reading blocks), and the block touches no
// line the refine anchor `export function target() {` names.
const PROSE_AND_FENCED_BLOCK = ["Make target return 2.", "", "```", "### src/target.mjs", "@@SEARCH", "  return 1;", "@@REPLACE", "  return 2;", "@@END", "```", ""];

function writeStory({ body = EDIT_BLOCK } = {}) {
  fs.writeFileSync(storyPath(), [
    "---", `id: "${STORY}"`, 'title: "Fixture"', "created: 1", "updated: 2", 'phase: "ready"',
    "targetFiles:", `  - path: "${TARGET}"`, '    op: "edit"', '    desc: "fixture edit"',
    "testRequirements:", '  - "fixture requirement"', "---", "", "## Problem", "body", "",
    "## Acceptance Criteria", "", "- [ ] target returns 2", "", "## Target Files", "", ...body,
  ].join("\n"));
}

async function approve() {
  const v = await call("rks_arch_verdict", { projectId: PROJECT_ID, storyId: STORY, findings: [], skipCommit: true });
  expect(v.verdict).toBe("approved");
}

// Story approved by the real handler, and the approved bytes committed (commit C).
async function approvedAndCommitted() {
  writeStory();
  await approve();
  git(["add", "-A"]);
  git(["commit", "-m", "arch approved"]);
  return fs.readFileSync(storyPath(), "utf8");
}

// A refine-style commit. By default its trailer names the tool read from a real rks_refine_apply commit.
function refineCommit(tool = refineTool, text = `\n## Refine\n${REFINE_TEXT}\n`) {
  fs.appendFileSync(storyPath(), text);
  git(["add", "-A"]);
  git(["commit", "-m", `docs(backlog): refine ${STORY}\n\n${provenanceTrailerLine({ tool })}`]);
}

function installPreCommit(lines) {
  const hook = path.join(root, ".git", "hooks", "pre-commit");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
}

function personCommit() {
  fs.appendFileSync(storyPath(), "\nhand edit\n");
  git(["add", "-A"]);
  git(["commit", "-m", "hand edit"]);
}

const suggestionTypes = async () => {
  const r = await call("rks_refine", { projectId: PROJECT_ID, problemId: STORY });
  return (r.suggestions || []).map((s) => s.type);
};
const restore = () =>
  call("rks_refine_apply", { projectId: PROJECT_ID, problemId: STORY, refinements: [{ type: "restore_approved_story" }] });
const staleIssue = async () => {
  const r = await runPlanReadyTool({ projectId: PROJECT_ID, problemId: STORY, projectRoot: root, readOnly: true });
  return (r.issues || []).some((i) => i.check === "story_changed_since_arch");
};
const planReady = () => runPlanReadyTool({ projectId: PROJECT_ID, problemId: STORY, projectRoot: root, readOnly: true });
const snapshot = () => ({ story: readOrNull(storyPath()), planner: readOrNull(plannerPath()), head: head() });
const notesStatus = () => git(["status", "--porcelain", "--untracked-files=all", "--", "notes"]);

// A real rks_refine_apply commit, made through the MCP server on a story ARCH never approved
// (that path still writes the story). Returns the tool= value of its Rks-Provenance trailer.
async function readRealRefineTool() {
  fs.writeFileSync(path.join(root, "notes", `${UNAPPROVED}.md`), [
    "---", `id: "${UNAPPROVED}"`, 'title: "Unapproved fixture"', "created: 1", "updated: 2", 'phase: "ready"', "---", "", "## Problem", "body", "",
  ].join("\n"));
  git(["add", "-A"]);
  git(["commit", "-m", "unapproved story"]);
  const before = head();
  const res = await call("rks_refine_apply", { projectId: PROJECT_ID, problemId: UNAPPROVED, refinements: [{ type: "acknowledge_multi_file" }] });
  expect(res.ok).toBe(true);
  expect(res.commitOk).toBe(true);
  expect(head()).not.toBe(before);
  const trailer = /^Rks-Provenance: .*\btool=(\S+)/m.exec(git(["log", "-1", "--format=%B"]));
  expect(trailer).not.toBeNull();
  return trailer[1];
}

// A fresh fixture repo. A test that needs two repos (one per Prettier config) calls
// tearDownRepo() then setUpRepo() between them.
async function setUpRepo() {
  root = makeTempDir("refine-restore-approved-story");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  // Isolate git config so no developer hook path, signing or template applies.
  fs.writeFileSync(path.join(root, ".gitconfig-empty"), "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, ".gitconfig-empty"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  git(["init", "-b", "feature/restore-test"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  git(["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(root, ".gitignore"), ".rks/\n.gitconfig-empty\n");
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID, root, kgFile: ".rks/kg.yaml", notes: { vaultPath: "notes" } }));
  fs.writeFileSync(path.join(root, ".rks", "kg.yaml"), "{}\n");
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, TARGET), TARGET_SOURCE);
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);
  vi.stubEnv("ROUTEKIT_PROJECT_ROOT", root);
  vi.stubEnv("ROUTEKIT_PROJECT_ID", PROJECT_ID);
  refineTool = await readRealRefineTool();
}

function tearDownRepo() {
  vi.unstubAllEnvs();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
}

beforeEach(setUpRepo);

afterEach(tearDownRepo);

describe("restore_approved_story — stale by refine only", () => {
  it("suggests restore_approved_story for a story changed only by refine commits", async () => {
    await approvedAndCommitted();
    refineCommit();
    expect(await staleIssue()).toBe(true);
    expect(await suggestionTypes()).toContain("restore_approved_story");
  });

  it("restores the approved bytes, moves the refine text to the planner note, and commits both in one commit", async () => {
    const approved = await approvedAndCommitted();
    refineCommit();
    const before = head();
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(storyPath(), "utf8")).toBe(approved);
    expect(readOrNull(plannerPath())).toContain(REFINE_TEXT);
    expect(git(["rev-list", "--count", `${before}..HEAD`]).trim()).toBe("1");
    const files = git(["show", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean);
    expect(files).toEqual(expect.arrayContaining([`notes/${STORY}.md`, `notes/${STORY}.planner-note.md`]));
    expect(await staleIssue()).toBe(false);
    const ready = await planReady();
    // plan_ready reports a pass as ready: true with no blocking issues.
    expect(ready.issues).toEqual([]);
    expect(ready.ready).toBe(true);
  });
});

describe("restore_approved_story — refusals", () => {
  it("refuses with needs_po_arch and writes nothing when a person committed after approval", async () => {
    await approvedAndCommitted();
    refineCommit();
    personCommit();
    const before = snapshot();
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("needs_po_arch");
    expect(snapshot()).toEqual(before);
  });

  it("refuses with needs_po_arch and writes nothing when no commit matches arch_subject", async () => {
    writeStory();
    await approve();
    refineCommit(); // the only commit of the story already holds the refine text
    const before = snapshot();
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("needs_po_arch");
    expect(snapshot()).toEqual(before);
  });
});

describe("restore_approved_story — control", () => {
  it("does not suggest restore_approved_story for an approved story that is not stale", async () => {
    await approvedAndCommitted();
    expect(await staleIssue()).toBe(false);
    expect(await suggestionTypes()).not.toContain("restore_approved_story");
  });
});

describe("restore_approved_story — hooks", () => {
  it("runs the pre-commit hook on the restore commit and leaves core.hooksPath unchanged", async () => {
    await approvedAndCommitted();
    refineCommit();
    const marker = path.join(root, ".git", "hook-ran.marker");
    const hook = path.join(root, ".git", "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\ntouch .git/hook-ran.marker\n", { mode: 0o755 });
    const hooksPathBefore = hooksPath();
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    expect(hooksPath()).toBe(hooksPathBefore);
  });
});

describe("restore_approved_story — real refine_apply provenance", () => {
  it("accepts the tool= value read from a real rks_refine_apply commit and refuses a different tool= value", async () => {
    expect(refineTool).toMatch(/^\S+$/);
    expect(refineTool).not.toBe("unknown-tool");
    expect(refineTool).not.toBe("dendron_update_field");
    const approved = await approvedAndCommitted();
    const approvedHead = head();
    // A trailer naming another tool is refused.
    refineCommit("dendron_update_field");
    const before = snapshot();
    const refused = await restore();
    expect(refused.ok).toBe(false);
    expect(refused.status).toBe("needs_po_arch");
    expect(snapshot()).toEqual(before);
    // The value from the real rks_refine_apply commit is accepted.
    git(["reset", "--hard", approvedHead]);
    refineCommit(refineTool);
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(storyPath(), "utf8")).toBe(approved);
  });
});

describe("restore_approved_story — anchors the refine commits added", () => {
  // backlog.fix.anchor-only-edit-story-reaches-build: a prose-only story approves no change to its existing target. ARCH
  // refuses it, and the identity anchor refine adds does not make it ready.
  it("refuses a prose-only modify target at ARCH, and refine's identity anchor does not make it ready", async () => {
    writeStory({ body: ["### src/target.mjs", "", "Make target return 2.", ""] });
    const v = await call("rks_arch_verdict", { projectId: PROJECT_ID, storyId: STORY, findings: [], skipCommit: true });
    expect(v.verdict).toBe("needs-revision");
    expect((v.gateIssues || []).filter((i) => i.check === "anchor_only_edit_target").map((i) => i.file)).toEqual([TARGET]);
    fs.appendFileSync(storyPath(), ANCHOR_REFINE);
    const ready = await planReady();
    expect(ready.ready).toBe(false);
    expect((ready.issues || []).filter((i) => i.check === "anchor_only_edit_target").map((i) => i.file)).toEqual([TARGET]);
  });

  it("records a refine-added @@SEARCH anchor for a modify target as a planner-note anchor, so plan_ready passes", async () => {
    // The approved text carries the target's change, but no anchor at `export function target() {`.
    writeStory({ body: PROSE_AND_FENCED_BLOCK });
    await approve();
    git(["add", "-A"]);
    git(["commit", "-m", "arch approved"]);
    const approved = fs.readFileSync(storyPath(), "utf8");
    // The refine commit added an identity anchor for the modify target.
    refineCommit(refineTool, "\n### src/target.mjs\n\n@@SEARCH\nexport function target() {\n@@REPLACE\nexport function target() {\n@@END\n");
    expect(await staleIssue()).toBe(true);
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(res.plannerNoteAnchorsRecorded).toBe(1);
    expect(fs.readFileSync(storyPath(), "utf8")).toBe(approved);
    expect(readOrNull(plannerPath())).toContain("### anchor: src/target.mjs");
    const ready = await planReady();
    expect(ready.issues).toEqual([]);
    expect(ready.ready).toBe(true);
    expect(ready.plannerNote.anchorsChecked).toBe(1);
  });
});

// backlog.fix.gate-excerpts-withhold-protected-paths AC5 (a): restore never opens a protected op:edit target,
// so whether it holds a refine-added SEARCH text decides nothing in the planner note. Every git process
// this case starts runs through the git helper (15 s timeout) or the in-process server, with HOME,
// USERPROFILE and XDG_CONFIG_HOME stubbed to a temp dir under os.tmpdir() before its repo is set up.
describe("restore_approved_story — protected op:edit targets", () => {
  const PROTECTED_TARGET = "secrets/app.mjs";
  const PROTECTED_MARKER = "QA_SYNTHETIC_SENTINEL_restore_5c2e";
  const TWO_ANCHOR_REFINE = "\n### src/target.mjs\n\n@@SEARCH\nexport function target() {\n@@REPLACE\nexport function target() {\n@@END\n\n### secrets/app.mjs\n\n@@SEARCH\nexport function guarded() {\n@@REPLACE\nexport function guarded() {\n@@END\n";
  const PROTECTED_TEXTS = Object.freeze({
    holds: [`// ${PROTECTED_MARKER}`, "export function guarded() {", "  return 0;", "}", ""].join("\n"),
    absent: [`// ${PROTECTED_MARKER}`, "export const nothing = 0;", ""].join("\n"),
  });

  function isolateHome() {
    const home = makeTempDir("refine-restore-egress-home");
    for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"]) vi.stubEnv(key, home);
  }

  function writeTwoTargetStory() {
    fs.writeFileSync(storyPath(), [
      "---", `id: "${STORY}"`, 'title: "Fixture"', "created: 1", "updated: 2", 'phase: "ready"',
      "targetFiles:",
      `  - path: "${TARGET}"`, '    op: "edit"', '    desc: "fixture edit"',
      `  - path: "${PROTECTED_TARGET}"`, '    op: "edit"', '    desc: "protected fixture edit"',
      "testRequirements:", '  - "fixture requirement"', "---", "", "## Problem", "body", "",
      "## Acceptance Criteria", "", "- [ ] target returns 2", "", "## Target Files", "",
      // backlog.fix.anchor-only-edit-story-reaches-build: both op:edit targets exist, so rks_arch_verdict refuses the
      // story (anchor_only_edit_target) unless each carries its real change. Each change sits in a plain fence, and
      // neither touches a line the refine anchors name. The protected block's SEARCH is in the "holds" text only;
      // the file is never opened, so that decides nothing.
      "Make target return 2 and guarded return 1.", "",
      "```", "### src/target.mjs", "@@SEARCH", "  return 1;", "@@REPLACE", "  return 2;", "@@END", "```", "",
      "```", `### ${PROTECTED_TARGET}`, "@@SEARCH", "  return 0;", "@@REPLACE", "  return 1;", "@@END", "```", "",
    ].join("\n"));
  }

  // The two section headers carry a timestamp and a session label, and the record names commit ids;
  // nothing else in the planner note may differ between the two runs.
  const comparablePlanner = (text) => String(text ?? "")
    .replace(/^(## (?:Refinement|Restored refine text)) .*$/gm, "$1 <label>")
    .replace(/\b[0-9a-f]{7,64}\b/g, "<hex>");

  async function restoreWith(protectedText) {
    tearDownRepo();
    isolateHome();
    await setUpRepo();
    fs.mkdirSync(path.join(root, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(root, PROTECTED_TARGET), protectedText);
    writeTwoTargetStory();
    await approve();
    git(["add", "-A"]);
    git(["commit", "-m", "arch approved"]);
    const approved = fs.readFileSync(storyPath(), "utf8");
    refineCommit(refineTool, TWO_ANCHOR_REFINE);
    const stale = await staleIssue();
    const spies = [
      vi.spyOn(fs, "readFileSync"),
      vi.spyOn(fs, "openSync"),
      vi.spyOn(fs.promises, "readFile"),
      vi.spyOn(fs.promises, "open"),
    ];
    let res = null;
    let opened = [];
    try {
      res = await restore();
    } finally {
      opened = spies.flatMap((s) => s.mock.calls.map((args) => String(args[0])));
      for (const s of spies) s.mockRestore();
    }
    return {
      res,
      stale,
      restored: fs.readFileSync(storyPath(), "utf8") === approved,
      planner: readOrNull(plannerPath()) ?? "",
      protectedOpens: opened.filter((p) => p.endsWith(path.join("secrets", "app.mjs"))).length,
      ordinaryReads: opened.filter((p) => p.endsWith(path.join("src", "target.mjs"))).length,
    };
  }

  it("writes no planner-note anchor for a protected target and the same planner note whether it holds the SEARCH text or not", async () => {
    const holds = await restoreWith(PROTECTED_TEXTS.holds);
    const absent = await restoreWith(PROTECTED_TEXTS.absent);
    const runs = [holds, absent];
    expect(runs.map((r) => [r.stale, r.res?.ok, r.restored])).toEqual([[true, true, true], [true, true, true]]);
    expect(runs.map((r) => r.res?.plannerNoteAnchorsRecorded)).toEqual([1, 1]);
    expect(runs.map((r) => r.planner.includes("### anchor: src/target.mjs"))).toEqual([true, true]);
    expect(runs.map((r) => r.planner.includes(`### anchor: ${PROTECTED_TARGET}`))).toEqual([false, false]);
    expect(comparablePlanner(holds.planner)).toBe(comparablePlanner(absent.planner));
    expect(runs.flatMap((r) => [r.planner, JSON.stringify(r.res)]).filter((t) => t.includes(PROTECTED_MARKER))).toEqual([]);
    expect(runs.map((r) => r.protectedOpens)).toEqual([0, 0]);
    expect(runs.map((r) => r.ordinaryReads > 0)).toEqual([true, true]);
  }, 120_000);
});

describe("restore_approved_story — commit failures", () => {
  it("puts both files and the index back and returns ok false when the pre-commit hook rejects the restore commit", async () => {
    await approvedAndCommitted();
    refineCommit();
    installPreCommit(["echo refused >&2", "exit 1"]);
    const before = snapshot();
    const statusBefore = notesStatus();
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_commit_failed");
    expect(res.commitOk).toBe(false);
    expect(res.filesRestored).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(notesStatus()).toBe(statusBefore);
    // The story is still stale, so restore can be suggested again.
    expect(await staleIssue()).toBe(true);
    expect(await suggestionTypes()).toContain("restore_approved_story");
  });

  it("returns ok false naming the changed path when a hook rewrites the restored story in the commit", async () => {
    await approvedAndCommitted();
    refineCommit();
    const storyRel = `notes/${STORY}.md`;
    installPreCommit([`echo formatted >> '${storyRel}'`, `git add -- '${storyRel}'`]);
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(res.commitOk).toBe(true);
    expect(res.changedPaths.map((c) => c.path)).toContain(storyRel);
  });
});

// backlog.fix.restore-result-survives-formatter: hooks that rewrite the planner note restore wrote.
const PRETTIER = path.join(path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", ".."), "node_modules", ".bin", "prettier");
const STORY_REL = `notes/${STORY}.md`;
const PLANNER_REL = `notes/${STORY}.planner-note.md`;
const ANCHOR_REFINE = "\n### src/target.mjs\n\n@@SEARCH\nexport function target() {\n@@REPLACE\nexport function target() {\n@@END\n";
const ANCHOR_ITEM = { item: "anchor: src/target.mjs", file: TARGET };
const REAL_PRETTIER_TIMEOUT = 60_000;

// A pre-commit hook that applies `transform` (JS source of a (text) => text function) to every
// staged planner note, then adds it back unless addBack is false.
function installPlannerNoteHook(transform, { addBack = true } = {}) {
  const script = path.join(root, ".git", "planner-note-transform.cjs");
  fs.writeFileSync(script, [
    "const fs = require('fs');",
    `const transform = ${transform};`,
    "for (const f of process.argv.slice(2)) fs.writeFileSync(f, transform(fs.readFileSync(f, 'utf8')));",
    "",
  ].join("\n"));
  installPreCommit([
    "files=$(git diff --cached --name-only --diff-filter=ACM -- 'notes/*.planner-note.md')",
    'if [ -z "$files" ]; then exit 0; fi',
    `'${process.execPath}' '${script}' $files`,
    ...(addBack ? ["git add -- $files"] : []),
  ]);
}

const QUOTE_TITLE = String.raw`(text) => text.replace(/^title: "(.*)"$/m, "title: '$1'")`;

// Approved story whose refine commit added an @@SEARCH anchor for src/target.mjs, so restore writes
// a planner note holding the item "anchor: src/target.mjs". Returns commit C's story bytes.
async function approvedWithRefineAnchor() {
  writeStory({ body: PROSE_AND_FENCED_BLOCK });
  await approve();
  git(["add", "-A"]);
  git(["commit", "-m", "arch approved"]);
  const cBytes = git(["show", `HEAD:${STORY_REL}`]);
  refineCommit(refineTool, ANCHOR_REFINE);
  return cBytes;
}

const plannerEntry = (res) => (res.changedPaths || []).find((c) => c.path === PLANNER_REL);

async function anchorContentsOfPath(text, file) {
  const { parsePlannerNoteItems } = await import("../../packages/mcp-rks/src/shared/planner-note.mjs");
  const { splitNoteFrontmatter } = await import("../../packages/mcp-rks/src/shared/frontmatter.mjs");
  return parsePlannerNoteItems(splitNoteFrontmatter(text).body).items
    .filter((i) => i.kind === "anchor" && i.path === file).map((i) => i.content);
}

async function anchorContentsOf(text) {
  const { parsePlannerNoteItems } = await import("../../packages/mcp-rks/src/shared/planner-note.mjs");
  const { splitNoteFrontmatter } = await import("../../packages/mcp-rks/src/shared/frontmatter.mjs");
  return parsePlannerNoteItems(splitNoteFrontmatter(text).body).items
    .filter((i) => i.kind === "anchor" && i.path === TARGET).map((i) => i.content);
}

// Restore under a real Prettier pre-commit hook on notes/*.md. `config` is a Prettier config object
// (written to a fixture file), or null for --no-config. The hook keeps a copy of each staged note as
// it was before Prettier ran, so the planner note restore wrote can be compared with HEAD.
function installRealPrettierHook(config) {
  expect(fs.existsSync(PRETTIER)).toBe(true);
  const configFile = path.join(root, ".git", "prettier-fixture.json");
  if (config) fs.writeFileSync(configFile, JSON.stringify(config));
  const configArgs = config ? ["--config", configFile] : ["--no-config"];
  installPreCommit([
    "files=$(git diff --cached --name-only --diff-filter=ACM -- 'notes/*.md')",
    'if [ -z "$files" ]; then exit 0; fi',
    "mkdir -p .git/prehook",
    'for f in $files; do cp "$f" ".git/prehook/$(basename "$f")"; done',
    'echo "$files" >> .git/prettier-hook-ran.log',
    `'${PRETTIER}' ${configArgs.map((a) => `'${a}'`).join(" ")} --write $files > /dev/null`,
    "git add -- $files",
  ]);
  return configArgs;
}

async function restoreUnderRealPrettier(config) {
  const configArgs = installRealPrettierHook(config);
  // The story is formatted before ARCH approves it, so the hook keeps its approval current.
  writeStory({ body: PROSE_AND_FENCED_BLOCK });
  execFileSync(PRETTIER, [...configArgs, "--write", STORY_REL], { cwd: root, timeout: 30_000 });
  await approve();
  git(["add", "-A"]);
  git(["commit", "-m", "arch approved"]);
  const cBytes = git(["show", `HEAD:${STORY_REL}`]);
  refineCommit(refineTool, ANCHOR_REFINE);
  expect(await suggestionTypes()).toContain("restore_approved_story");
  const res = await restore();
  const writtenPlanner = readOrNull(path.join(root, ".git", "prehook", `${STORY}.planner-note.md`));
  let committedPlanner = null;
  try { committedPlanner = git(["show", `HEAD:${PLANNER_REL}`]); } catch { committedPlanner = null; }
  return { res, cBytes, writtenPlanner, committedPlanner };
}

// backlog.fix.planner-note-survives-prettier: planner-note items for a path with a __tests__ segment,
// whose double underscores a markdown formatter can read as strong emphasis in a heading.
const TESTS_TARGET = "src/__tests__/target.test.ts";
const TESTS_ANCHOR = 'const md = "```js *bold* __under__ $x";';
const TESTS_SOURCE = ['import { target } from "../target.mjs";', TESTS_ANCHOR, "export const checked = target() === 1 && md.length > 0;", ""].join("\n");
const PRETTIER_CONFIGS = [null, { singleQuote: true }];
const configName = (config) => (config ? JSON.stringify(config) : "--no-config");

function writeTestsStory() {
  fs.writeFileSync(storyPath(), [
    "---", `id: "${STORY}"`, 'title: "Fixture"', "created: 1", "updated: 2", 'phase: "ready"',
    "targetFiles:", `  - path: "${TARGET}"`, '    op: "edit"', '    desc: "fixture edit"',
    `  - path: "${TESTS_TARGET}"`, '    op: "edit"', '    desc: "fixture test edit"',
    "testRequirements:", '  - "fixture requirement"', "---", "", "## Problem", "body", "",
    "## Acceptance Criteria", "", "- [ ] target returns 2", "", "## Target Files", "",
    `Change \`${TARGET}\` and \`${TESTS_TARGET}\`.`, "",
    // backlog.fix.anchor-only-edit-story-reaches-build: both targets exist, so each carries its real change, fenced so
    // Prettier does not read the __tests__ heading as strong emphasis or reflow the block.
    "```", "### src/target.mjs", "@@SEARCH", "  return 1;", "@@REPLACE", "  return 2;", "@@END", "```", "",
    "```", `### ${TESTS_TARGET}`, "@@SEARCH", "export const checked = target() === 1 && md.length > 0;", "@@REPLACE", "export const checked = target() === 2 && md.length > 0;", "@@END", "```", "",
  ].join("\n"));
}

// The __tests__ file, committed before any hook is installed.
function commitTestsTarget() {
  fs.mkdirSync(path.join(root, "src", "__tests__"), { recursive: true });
  fs.writeFileSync(path.join(root, TESTS_TARGET), TESTS_SOURCE);
  git(["add", "-A"]);
  git(["commit", "-m", "tests target"]);
}

// The story, formatted by Prettier before ARCH approves it, approved and committed under the hook.
async function approvedTestsStoryUnderPrettier(configArgs) {
  writeTestsStory();
  execFileSync(PRETTIER, [...configArgs, "--write", STORY_REL], { cwd: root, timeout: 30_000 });
  await approve();
  git(["add", "-A"]);
  git(["commit", "-m", "arch approved"]);
}

const fenceBodiesOf = (text) => [...String(text).matchAll(/^(`{3,})rks-[a-z]+[^\n]*\n([\s\S]*?)\n\1$/gm)].map((m) => m[2]);

// What Prettier changed between the planner note rks wrote and the one the commit holds.
async function prettierChanges(written, committed) {
  const { splitNoteFrontmatter } = await import("../../packages/mcp-rks/src/shared/frontmatter.mjs");
  const linesOf = (text, re) => String(text).split("\n").filter((l) => re.test(l));
  const pair = (w, c) => ({ same: JSON.stringify(w) === JSON.stringify(c), written: w, committed: c });
  return {
    frontmatter: pair(splitNoteFrontmatter(written).frontmatter, splitNoteFrontmatter(committed).frontmatter),
    headings: pair(linesOf(written, /^### /), linesOf(committed, /^### /)),
    fenceOpenLines: pair(linesOf(written, /^`{3,}rks-/), linesOf(committed, /^`{3,}rks-/)),
    fenceBodies: pair(fenceBodiesOf(written), fenceBodiesOf(committed)),
  };
}

// Prettier run once more over the committed planner note, through stdin; nothing is written.
const prettierAgain = (configArgs, text) =>
  execFileSync(PRETTIER, [...configArgs, "--stdin-filepath", PLANNER_REL], { cwd: root, input: text, encoding: "utf8", timeout: 30_000 });

// The real rks_refine_apply handler on an approved story under a real Prettier pre-commit hook, with
// a __tests__ anchor, a test exemplar and a context item for the __tests__ path.
async function refineUnderRealPrettier(config) {
  commitTestsTarget();
  const hooksPathBefore = hooksPath();
  const configArgs = installRealPrettierHook(config);
  await approvedTestsStoryUnderPrettier(configArgs);
  const res = await call("rks_refine_apply", {
    projectId: PROJECT_ID,
    problemId: STORY,
    refinements: [
      { type: "add_search_pattern", data: { file: TESTS_TARGET, anchors: [TESTS_ANCHOR] } },
      { type: "add_test_exemplar", data: { editTargetDirs: ["src/target"] } },
      { type: "add_code_snippet", data: { file: TESTS_TARGET } },
    ],
  });
  const writtenPlanner = readOrNull(path.join(root, ".git", "prehook", `${STORY}.planner-note.md`));
  let committedPlanner = null;
  try { committedPlanner = git(["show", `HEAD:${PLANNER_REL}`]); } catch { committedPlanner = null; }
  const changes = writtenPlanner && committedPlanner ? await prettierChanges(writtenPlanner, committedPlanner) : null;
  return { res, configArgs, writtenPlanner, committedPlanner, changes, hooksPathBefore };
}

// The record of what Prettier changed, asserted per config: Prettier rewrote every item heading's
// __tests__ to **tests** (so the fix is exercised), kept every fence opening line and fence body, and
// re-quoted the frontmatter only under singleQuote.
const prettierRecord = (changes) => ({
  frontmatterSame: changes.frontmatter.same,
  headingsSame: changes.headings.same,
  committedItemHeadings: changes.headings.committed.filter((h) => /^### [a-z-]+: /.test(h)),
  fenceOpenLinesSame: changes.fenceOpenLines.same,
  fenceOpenLines: changes.fenceOpenLines.committed,
  fenceBodiesSame: changes.fenceBodies.same,
});
const TESTS_PATH_INFO = "path=src%2F__tests__%2Ftarget.test.ts";
const expectedRecord = (config, kinds, openLines) => ({
  frontmatterSame: config === null,
  headingsSame: false,
  committedItemHeadings: kinds.map((k) => `### ${k}: src/**tests**/target.test.ts`),
  fenceOpenLinesSame: true,
  fenceOpenLines: openLines,
  fenceBodiesSame: true,
});
const ticks = (n) => "`".repeat(n);
// The anchor and the exemplar hold a run of three backticks, so their fences are four long.
const REFINE_OPEN_LINES = [`${ticks(4)}rks-anchor ${TESTS_PATH_INFO}`, `${ticks(4)}rks-exemplar ${TESTS_PATH_INFO}`, `${ticks(3)}rks-context ${TESTS_PATH_INFO}`];
const RESTORE_OPEN_LINES = [`${ticks(4)}rks-anchor ${TESTS_PATH_INFO}`];

// The written items, as [kind, path, content]: the anchor and the context are known exactly; the
// exemplar is the __tests__ file text.
const WRITTEN_TESTS_ITEMS = [
  ["anchor", TESTS_TARGET, TESTS_ANCHOR],
  ["exemplar", TESTS_TARGET, TESTS_SOURCE],
  ["context", TESTS_TARGET, TESTS_TARGET],
];

async function readBackOf(flow) {
  const { readPlannerNote } = await import("../../packages/mcp-rks/src/shared/planner-note.mjs");
  const read = readPlannerNote(root, STORY);
  const ready = await planReady();
  expect(Array.isArray(ready.issues)).toBe(true);
  const issues = ready.issues.map((i) => i.check);
  return {
    ok: flow.res.ok,
    hookChanged: flow.res.hookChanged,
    stale: read.stale,
    items: [...read.items.map((i) => [i.kind, i.path, i.content])].sort(),
    orphanFences: read.orphanFences,
    changedByHook: issues.includes("planner_note_changed_by_hook"),
    anchorOutdated: issues.includes("planner_note_anchor_outdated"),
  };
}
const EXPECTED_READ_BACK = {
  ok: true, hookChanged: false, stale: false, items: [...WRITTEN_TESTS_ITEMS].sort(), orphanFences: [], changedByHook: false, anchorOutdated: false,
};

// restore_approved_story under a real Prettier hook, for a refine commit that added an @@SEARCH
// anchor for the __tests__ target. The refine commit itself is made with the hook set aside, so
// Prettier formats only the commits rks makes (approval and restore).
async function restoreTestsAnchorUnderRealPrettier(config) {
  commitTestsTarget();
  const hooksPathBefore = hooksPath();
  const configArgs = installRealPrettierHook(config);
  await approvedTestsStoryUnderPrettier(configArgs);
  const hook = path.join(root, ".git", "hooks", "pre-commit");
  fs.renameSync(hook, hook + ".off");
  refineCommit(refineTool, `\n### ${TESTS_TARGET}\n\n@@SEARCH\n${TESTS_ANCHOR}\n@@REPLACE\n${TESTS_ANCHOR}\n@@END\n`);
  fs.renameSync(hook + ".off", hook);
  const res = await restore();
  const writtenPlanner = readOrNull(path.join(root, ".git", "prehook", `${STORY}.planner-note.md`));
  let committedPlanner = null;
  try { committedPlanner = git(["show", `HEAD:${PLANNER_REL}`]); } catch { committedPlanner = null; }
  const changes = writtenPlanner && committedPlanner ? await prettierChanges(writtenPlanner, committedPlanner) : null;
  return { res, configArgs, writtenPlanner, committedPlanner, changes, hooksPathBefore };
}

// Run `flow` once per Prettier config, each in a fresh fixture repo, and collect `measure` of each.
async function perConfig(flow, measure) {
  const results = [];
  for (const [n, config] of PRETTIER_CONFIGS.entries()) {
    if (n > 0) {
      tearDownRepo();
      await setUpRepo();
    }
    const run = await flow(config);
    results.push({ config: configName(config), ...(await measure(run)) });
  }
  return results;
}

describe("restore_approved_story — formatter hooks", () => {
  it("returns ok true and names the planner note in hookReformatted when a hook only changes its title quote style", async () => {
    const cBytes = await approvedWithRefineAnchor();
    installPlannerNoteHook(QUOTE_TITLE);
    const res = await restore();
    // The hook did change the committed planner note.
    expect(git(["show", `HEAD:${PLANNER_REL}`])).toMatch(/^title: 'Planner note for /m);
    expect(res.ok).toBe(true);
    expect(res.commitOk).toBe(true);
    expect(res.hookReformatted).toEqual([PLANNER_REL]);
    expect(git(["show", `HEAD:${STORY_REL}`])).toBe(cBytes);
    expect(fs.readFileSync(storyPath(), "utf8")).toBe(cBytes);
  });

  it("returns ok true under a real Prettier hook with a singleQuote config and keeps the approved story bytes", async () => {
    const { res, cBytes, writtenPlanner, committedPlanner } = await restoreUnderRealPrettier({ singleQuote: true });
    expect(res.ok).toBe(true);
    expect(res.commitOk).toBe(true);
    expect(git(["show", `HEAD:${STORY_REL}`])).toBe(cBytes);
    // Prettier did reformat the planner note restore wrote, and the result names it.
    expect(writtenPlanner).not.toBeNull();
    expect(committedPlanner).not.toBe(writtenPlanner);
    expect(res.hookReformatted).toEqual([PLANNER_REL]);
    expect(await anchorContentsOf(committedPlanner)).toEqual(["export function target() {"]);
  }, REAL_PRETTIER_TIMEOUT);

  it("returns ok true with no hookReformatted under a real Prettier hook with --no-config, which leaves the planner note as written", async () => {
    const { res, cBytes, writtenPlanner, committedPlanner } = await restoreUnderRealPrettier(null);
    expect(res.ok).toBe(true);
    expect(res.commitOk).toBe(true);
    expect(git(["show", `HEAD:${STORY_REL}`])).toBe(cBytes);
    expect(writtenPlanner).not.toBeNull();
    expect(committedPlanner).toBe(writtenPlanner);
    expect(res.hookReformatted).toBeUndefined();
    expect(await anchorContentsOf(committedPlanner)).toEqual(["export function target() {"]);
  }, REAL_PRETTIER_TIMEOUT);

  // backlog.fix.planner-note-survives-prettier
  it("under a real Prettier hook with --no-config, refine_apply items with a __tests__ path read back as written, hookChanged is false and plan_ready passes", async () => {
    const flow = await refineUnderRealPrettier(null);
    expect(flow.writtenPlanner).not.toBeNull();
    expect(prettierRecord(flow.changes)).toEqual(expectedRecord(null, ["anchor", "exemplar", "context"], REFINE_OPEN_LINES));
    expect(await readBackOf(flow)).toEqual(EXPECTED_READ_BACK);
  }, REAL_PRETTIER_TIMEOUT);

  it("under a real Prettier hook with a singleQuote config, refine_apply items with a __tests__ path read back as written, hookChanged is false and plan_ready passes", async () => {
    const flow = await refineUnderRealPrettier({ singleQuote: true });
    expect(flow.writtenPlanner).not.toBeNull();
    expect(prettierRecord(flow.changes)).toEqual(expectedRecord({ singleQuote: true }, ["anchor", "exemplar", "context"], REFINE_OPEN_LINES));
    expect(await readBackOf(flow)).toEqual(EXPECTED_READ_BACK);
  }, REAL_PRETTIER_TIMEOUT);

  it("returns ok true and not restore_changed_by_hook under a real Prettier hook for a planner note carrying a __tests__ anchor", async () => {
    const got = await perConfig(restoreTestsAnchorUnderRealPrettier, async ({ res, writtenPlanner, changes }) => ({
      record: prettierRecord(changes),
      ok: res.ok,
      commitOk: res.commitOk,
      changedByHook: res.status === "restore_changed_by_hook",
      anchorWritten: (await anchorContentsOfPath(writtenPlanner, TESTS_TARGET)),
      anchorRead: (await import("../../packages/mcp-rks/src/shared/planner-note.mjs")).readPlannerNote(root, STORY).items
        .filter((i) => i.kind === "anchor").map((i) => [i.path, i.content]),
    }));
    expect(got).toEqual(PRETTIER_CONFIGS.map((config) => ({
      config: configName(config), record: expectedRecord(config, ["anchor"], RESTORE_OPEN_LINES), ok: true, commitOk: true, changedByHook: false, anchorWritten: [TESTS_ANCHOR], anchorRead: [[TESTS_TARGET, TESTS_ANCHOR]],
    })));
  }, 2 * REAL_PRETTIER_TIMEOUT);

  it("under both Prettier configs every planner-note fence body is kept and a second Prettier run changes nothing", async () => {
    const got = await perConfig(refineUnderRealPrettier, async ({ configArgs, writtenPlanner, committedPlanner, changes }) => ({
      fenceCount: fenceBodiesOf(writtenPlanner).length,
      fenceBodiesKept: changes.fenceBodies.same,
      secondRunUnchanged: prettierAgain(configArgs, committedPlanner) === committedPlanner,
    }));
    expect(got).toEqual(PRETTIER_CONFIGS.map((config) => ({ config: configName(config), fenceCount: 3, fenceBodiesKept: true, secondRunUnchanged: true })));
  }, 2 * REAL_PRETTIER_TIMEOUT);

  it("the Prettier flows run the pre-commit hook, keep core.hooksPath and leave no .prettierignore", async () => {
    const measure = async ({ hooksPathBefore }) => ({
      hookRan: (readOrNull(path.join(root, ".git", "prettier-hook-ran.log")) || "").includes(PLANNER_REL),
      hooksPathKept: hooksPath() === hooksPathBefore,
      prettierIgnore: fs.existsSync(path.join(root, ".prettierignore")),
    });
    const refined = await perConfig(refineUnderRealPrettier, measure);
    tearDownRepo();
    await setUpRepo();
    const restored = { config: "--no-config", ...(await measure(await restoreTestsAnchorUnderRealPrettier(null))) };
    const expected = (config) => ({ config, hookRan: true, hooksPathKept: true, prettierIgnore: false });
    expect([...refined, restored]).toEqual([...PRETTIER_CONFIGS.map((c) => expected(configName(c))), expected("--no-config")]);
  }, 3 * REAL_PRETTIER_TIMEOUT);

  it("returns restore_changed_by_hook naming the fence when a hook leaves a planner-note fence outside every item", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(String.raw`(text) => text.trimEnd() + "\n\n\x60\x60\x60rks-anchor\nstray\n\x60\x60\x60\n"`);
    const res = await restore();
    expect(git(["show", `HEAD:${PLANNER_REL}`])).toContain("stray");
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(plannerEntry(res).changedItems).toEqual([]);
    expect(plannerEntry(res).orphanFences.map((o) => o.text)).toEqual(["```rks-anchor"]);
  });

  it("returns restore_changed_by_hook naming the item when a hook duplicates a planner-note item", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(String.raw`(text) => { const m = /^### anchor: src\/target\.mjs\n\n(\x60{3,})rks-anchor(?: [^\n]*)?\n[\s\S]*?\n\1$/m.exec(text); return text.trimEnd() + "\n\n" + m[0] + "\n"; }`);
    const res = await restore();
    expect(git(["show", `HEAD:${PLANNER_REL}`]).split("### anchor: src/target.mjs").length - 1).toBe(2);
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(plannerEntry(res).changedItems).toEqual([ANCHOR_ITEM]);
  });

  it("keeps hookReformatted on the result when a hook changes the story and only reformats the planner note", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(QUOTE_TITLE);
    fs.appendFileSync(path.join(root, ".git", "hooks", "pre-commit"), [`echo formatted >> '${STORY_REL}'`, `git add -- '${STORY_REL}'`, ""].join("\n"));
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(res.changedPaths.map((c) => c.path)).toEqual([STORY_REL]);
    expect(res.hookReformatted).toEqual([PLANNER_REL]);
  });

  it("returns restore_changed_by_hook naming the frontmatter check when a hook changes a planner-note frontmatter value", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(String.raw`(text) => text.replace(/^archSubject: .*$/m, 'archSubject: "changed-by-hook"')`);
    const res = await restore();
    expect(git(["show", `HEAD:${PLANNER_REL}`])).toMatch(/^archSubject: "changed-by-hook"$/m);
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(res.commitOk).toBe(true);
    expect(plannerEntry(res)).toMatchObject({ failedChecks: ["frontmatter"], frontmatterMatches: false, diskMatchesHead: true, changedItems: [] });
    expect(res.message).toContain("planner-note checks failed: frontmatter");
  });

  it("returns restore_changed_by_hook naming the frontmatter check when a hook makes the planner-note frontmatter unparseable", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(String.raw`(text) => text.replace(/^title: .*$/m, 'title: "unterminated')`);
    const res = await restore();
    expect(git(["show", `HEAD:${PLANNER_REL}`])).toMatch(/^title: "unterminated$/m);
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(plannerEntry(res)).toMatchObject({ failedChecks: ["frontmatter"], frontmatterMatches: false });
  });

  it("names the disk check when a hook reformats the planner note on disk without adding it back", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(QUOTE_TITLE, { addBack: false });
    const res = await restore();
    expect(res.status).toBe("restore_changed_by_hook");
    expect(plannerEntry(res)).toMatchObject({ failedChecks: ["disk_differs_from_head"], frontmatterMatches: true, diskMatchesHead: false });
    expect(res.message).toContain("planner-note checks failed: disk_differs_from_head");
  });

  it("returns restore_changed_by_hook naming the item when a hook changes a planner-note item", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(String.raw`(text) => text.replace(/^export function target\(\) \{$/m, "export function target () {")`);
    const res = await restore();
    expect(git(["show", `HEAD:${PLANNER_REL}`])).toContain("export function target () {");
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(res.commitOk).toBe(true);
    expect(plannerEntry(res).changedItems).toContainEqual(ANCHOR_ITEM);
  });

  it("returns restore_changed_by_hook naming the item when a hook drops a planner-note item", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(String.raw`(text) => text.replace(/^### anchor: src\/target\.mjs\n\n(` + "`{3,}" + String.raw`)rks-anchor(?: [^\n]*)?\n[\s\S]*?\n\1\n?/m, "")`);
    const res = await restore();
    expect(git(["show", `HEAD:${PLANNER_REL}`])).not.toContain("### anchor: src/target.mjs");
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(plannerEntry(res).changedItems).toContainEqual(ANCHOR_ITEM);
  });

  it("returns restore_changed_by_hook naming the item when a hook adds a planner-note item", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(`(text) => text.trimEnd() + "\\n\\n### anchor: src/other.mjs\\n\\n\`\`\`rks-anchor\\nexport const other = 1;\\n\`\`\`\\n"`);
    const res = await restore();
    expect(git(["show", `HEAD:${PLANNER_REL}`])).toContain("### anchor: src/other.mjs");
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(plannerEntry(res).changedItems).toContainEqual({ item: "anchor: src/other.mjs", file: "src/other.mjs" });
  });

  it("returns restore_changed_by_hook naming the planner note when a hook reformats it on disk without adding it back", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(QUOTE_TITLE, { addBack: false });
    const res = await restore();
    // Disk differs from HEAD: the hook changed the file but did not add it back.
    expect(fs.readFileSync(plannerPath(), "utf8")).not.toBe(git(["show", `HEAD:${PLANNER_REL}`]));
    expect(res.ok).toBe(false);
    expect(res.status).toBe("restore_changed_by_hook");
    expect(res.changedPaths.map((c) => c.path)).toContain(PLANNER_REL);
  });

  it("plan_ready raises no story_changed_since_arch and no planner_note_changed_by_hook after a reformat-only restore", async () => {
    await approvedWithRefineAnchor();
    installPlannerNoteHook(QUOTE_TITLE);
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(res.hookReformatted).toEqual([PLANNER_REL]);
    const checks = ((await planReady()).issues || []).map((i) => i.check);
    expect(checks).not.toContain("story_changed_since_arch");
    expect(checks).not.toContain("planner_note_changed_by_hook");
  });
});

// backlog.fix.restore-checks-later-commits-by-ancestry: later commits are the C..HEAD history range.
const SIDE_BRANCH = "side/story-edit";
const OLD_DATE = "2001-01-01T00:00:00Z"; // older than any commit C made by the test

// A person's edit to the story's Problem body (away from the end, where refine appends), committed
// with author and committer dates older than C. Returns the commit sha.
function personCommitDatedBefore(date = OLD_DATE) {
  const text = fs.readFileSync(storyPath(), "utf8");
  fs.writeFileSync(storyPath(), text.replace("## Problem\nbody\n", "## Problem\nbody\nperson side-branch edit\n"));
  git(["add", "-A"]);
  execFileSync("git", ["commit", "-m", "person side-branch edit"], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
  });
  return head();
}

describe("restore_approved_story — merged branches", () => {
  async function mergedPersonBranch() {
    await approvedAndCommitted();
    const c = head();
    const working = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    git(["checkout", "-b", SIDE_BRANCH]);
    const person = personCommitDatedBefore();
    git(["checkout", working]);
    refineCommit();
    git(["merge", "--no-ff", "-m", "merge side branch", SIDE_BRANCH]);
    // The person's commit is in HEAD, dated before C.
    expect(git(["merge-base", "--is-ancestor", person, "HEAD"])).toBe("");
    expect(Number(git(["log", "-1", "--format=%ct", person]).trim()))
      .toBeLessThan(Number(git(["log", "-1", "--format=%ct", c]).trim()));
    return { c, person };
  }

  it("refuses with needs_po_arch and writes nothing when a person's side-branch commit dated before approval is merged after it", async () => {
    await mergedPersonBranch();
    expect(await staleIssue()).toBe(true);
    const before = snapshot();
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("needs_po_arch");
    expect(snapshot()).toEqual(before);
  });

  it("names the person's side-branch commit in the refusal, not only the merge commit", async () => {
    const { person } = await mergedPersonBranch();
    const res = await restore();
    expect(res.status).toBe("needs_po_arch");
    expect(res.message).toContain(person.slice(0, 12));
  });

  it("restores a story whose refine-only side branch was merged with a fast-forward and reports the C..HEAD commits as laterCommits", async () => {
    const approved = await approvedAndCommitted();
    const c = head();
    const working = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    git(["checkout", "-b", SIDE_BRANCH]);
    refineCommit();
    const r1 = head();
    refineCommit(refineTool, "\n## Refine 2\nsecond refine\n");
    const r2 = head();
    git(["checkout", working]);
    git(["merge", "--ff-only", SIDE_BRANCH]);
    expect(head()).toBe(r2);
    // Every commit in C..HEAD touched the story.
    expect(git(["rev-list", `${c}..HEAD`]).split("\n").filter(Boolean).sort()).toEqual([r1, r2].sort());
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(storyPath(), "utf8")).toBe(approved);
    expect(res.laterCommits).toEqual([r2, r1]);
  });

  it("restores a story whose refine-only side branch was merged with --no-ff", async () => {
    const approved = await approvedAndCommitted();
    const working = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    git(["checkout", "-b", SIDE_BRANCH]);
    refineCommit();
    const r1 = head();
    refineCommit(refineTool, "\n## Refine 2\nsecond refine\n");
    const r2 = head();
    git(["checkout", working]);
    // An unrelated commit on the working branch, so the merge is a true merge.
    fs.appendFileSync(path.join(root, "README.md"), "unrelated\n");
    git(["add", "-A"]);
    git(["commit", "-m", "unrelated change"]);
    git(["merge", "--no-ff", "-m", "merge refine side branch", SIDE_BRANCH]);
    const merge = head();
    expect(git(["rev-list", "--parents", "-n", "1", merge]).trim().split(" ")).toHaveLength(3);
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(storyPath(), "utf8")).toBe(approved);
    expect([...res.laterCommits].sort()).toEqual([r1, r2].sort());
    expect(res.laterCommits).not.toContain(merge);
  });
});

// backlog.fix.restore-merge-skip-requires-approved-ancestor: a merge is skipped only when its story
// blob equals the blob of a parent that descends from the approved commit C.
describe("restore_approved_story — merge ancestry", () => {
  afterEach(() => { childProcessFlags.failMergeBase = false; });

  const STORY_REL_PATH = `notes/${STORY}.md`;
  const blobOf = (rev) => git(["rev-parse", `${rev}:./${STORY_REL_PATH}`]).trim();
  // Exit status of `git merge-base --is-ancestor`, observed (0 ancestor, 1 not an ancestor).
  const isAncestorStatus = (ancestor, rev) => {
    try {
      git(["merge-base", "--is-ancestor", ancestor, rev]);
      return 0;
    } catch (e) {
      return e.status;
    }
  };
  // Start a --no-ff merge without committing; a conflict is expected in some fixtures (resolved by
  // the caller). Any other failure leaves no merge in progress, which the MERGE_HEAD check catches.
  const mergeNoCommit = (branch) => {
    try { git(["merge", "--no-ff", "--no-commit", branch]); } catch { /* conflict: checked below */ }
    expect(git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).trim()).toBe(git(["rev-parse", branch]).trim());
  };

  // C, a refine commit R1 on a side branch forked from C, a different refine commit R2 on the working
  // branch, then a merge resolved to the side branch's story (R1's blob). R1 descends from C.
  async function mergeDiscardingOneSide() {
    const approved = await approvedAndCommitted();
    const c = head();
    const working = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    git(["checkout", "-b", SIDE_BRANCH]);
    refineCommit(refineTool, "\n## Refine side\nside refine text\n");
    const r1 = head();
    git(["checkout", working]);
    refineCommit(refineTool, "\n## Refine working\nworking refine text\n");
    const r2 = head();
    mergeNoCommit(SIDE_BRANCH);
    git(["checkout", SIDE_BRANCH, "--", STORY_REL_PATH]);
    git(["commit", "-m", "merge side branch taking its story"]);
    const merge = head();
    expect(git(["rev-list", "--parents", "-n", "1", merge]).trim().split(" ")).toEqual([merge, r2, r1]);
    expect(blobOf(merge)).toBe(blobOf(r1));
    expect(blobOf(merge)).not.toBe(blobOf(r2));
    expect(isAncestorStatus(c, r1)).toBe(0);
    return { approved, c, r1, r2, merge };
  }

  it("refuses a merge that takes the story of a side branch forked before the approved commit", async () => {
    // A: approved bytes. P: a person's edit (approval now stale). Side branch forked at P.
    const approvedText = await approvedAndCommitted();
    personCommit();
    const working = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    git(["checkout", "-b", SIDE_BRANCH]);
    fs.writeFileSync(path.join(root, "side.txt"), "unrelated side change\n");
    git(["add", "-A"]);
    git(["commit", "-m", "unrelated side change"]);
    const side = head();
    git(["checkout", working]);
    // C: the approved bytes again, so the approval is current at C.
    fs.writeFileSync(storyPath(), approvedText);
    git(["add", "-A"]);
    git(["commit", "-m", "back to the approved story"]);
    const c = head();
    // A refine branch from C.
    const REFINE_BRANCH = "side/refine";
    git(["checkout", "-b", REFINE_BRANCH]);
    refineCommit();
    const r = head();
    git(["checkout", working]);
    // The merge takes the side branch's (pre-approval) story and carries no provenance trailer.
    mergeNoCommit(SIDE_BRANCH);
    git(["checkout", SIDE_BRANCH, "--", STORY_REL_PATH]);
    git(["commit", "-m", "merge side branch"]);
    const merge = head();
    expect(git(["rev-list", "--parents", "-n", "1", merge]).trim().split(" ")).toEqual([merge, c, side]);
    expect(blobOf(merge)).toBe(blobOf(side));
    expect(isAncestorStatus(c, side)).toBe(1);
    // Then the refine branch is merged, resolved to its story. That later merge matches R, which
    // descends from C, so the newest-first story log follows R to C and C is the approved commit.
    mergeNoCommit(REFINE_BRANCH);
    git(["checkout", REFINE_BRANCH, "--", STORY_REL_PATH]);
    git(["commit", "-m", "merge refine branch"]);
    const last = head();
    expect(blobOf(last)).toBe(blobOf(r));
    expect(git(["log", "--format=%H", "--", STORY_REL_PATH]).split("\n").filter(Boolean)).toContain(c);
    expect(git(["log", "--full-history", "--format=%H", `${c}..HEAD`, "--", STORY_REL_PATH]).split("\n")).toContain(merge);
    expect(await staleIssue()).toBe(true);
    const before = snapshot();
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("needs_po_arch");
    expect(res.cause).toBe("later_commit_not_refine");
    expect(res.message).toContain(merge.slice(0, 12));
    expect(snapshot()).toEqual(before);
  });

  // The plain topology: only the side-branch merge after C. The merge's story equals the side
  // parent's, so the newest-first story log that chooses the approved commit follows that parent and
  // never lists C; the approved commit chosen is A, and P and C are refused. Which commit is chosen
  // there is owned by backlog.fix.restore-approved-commit-chosen-by-ancestry. This test pins that the
  // plain case is refused and writes nothing.
  it("refuses, and writes nothing, when only a merge taking a pre-approval side branch's story follows the approved commit", async () => {
    const approvedText = await approvedAndCommitted();
    const a = head();
    personCommit();
    const p = head();
    const working = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    git(["checkout", "-b", SIDE_BRANCH]);
    fs.writeFileSync(path.join(root, "side.txt"), "unrelated side change\n");
    git(["add", "-A"]);
    git(["commit", "-m", "unrelated side change"]);
    const side = head();
    git(["checkout", working]);
    fs.writeFileSync(storyPath(), approvedText);
    git(["add", "-A"]);
    git(["commit", "-m", "back to the approved story"]);
    const c = head();
    mergeNoCommit(SIDE_BRANCH);
    git(["checkout", SIDE_BRANCH, "--", STORY_REL_PATH]);
    git(["commit", "-m", "merge side branch"]);
    const merge = head();
    expect(blobOf(merge)).toBe(blobOf(side));
    expect(isAncestorStatus(c, side)).toBe(1);
    const before = snapshot();
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("needs_po_arch");
    expect(res.cause).toBe("later_commit_not_refine");
    expect(res.message).toContain(`after the approved commit ${a.slice(0, 12)} `);
    expect(res.message).toContain("2 commit(s)");
    expect(res.message).toContain(p.slice(0, 12));
    expect(res.message).toContain(c.slice(0, 12));
    expect(res.message).not.toContain(merge.slice(0, 12));
    expect(snapshot()).toEqual(before);
  });

  it("refuses a hand-edited merge whose story matches no parent", async () => {
    await approvedAndCommitted();
    const working = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    git(["checkout", "-b", SIDE_BRANCH]);
    refineCommit();
    const r1 = head();
    git(["checkout", working]);
    fs.appendFileSync(path.join(root, "README.md"), "unrelated\n");
    git(["add", "-A"]);
    git(["commit", "-m", "unrelated change"]);
    const other = head();
    mergeNoCommit(SIDE_BRANCH);
    fs.appendFileSync(storyPath(), "\nhand edit in the merge\n");
    git(["add", "-A"]);
    git(["commit", "-m", "merge side branch with a hand edit"]);
    const merge = head();
    expect(git(["rev-list", "--parents", "-n", "1", merge]).trim().split(" ")).toEqual([merge, other, r1]);
    expect(blobOf(merge)).not.toBe(blobOf(r1));
    expect(blobOf(merge)).not.toBe(blobOf(other));
    expect(git(["log", "-1", "--format=%B", merge])).not.toMatch(/^Rks-Provenance:/m);
    const before = snapshot();
    const res = await restore();
    expect(res.ok).toBe(false);
    expect(res.status).toBe("needs_po_arch");
    expect(res.cause).toBe("later_commit_not_refine");
    expect(res.message).toContain(merge.slice(0, 12));
    expect(snapshot()).toEqual(before);
  });

  it("restores when a merge discards one side by taking the story of a parent that descends from the approved commit", async () => {
    const { approved, r1, r2, merge } = await mergeDiscardingOneSide();
    const res = await restore();
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(storyPath(), "utf8")).toBe(approved);
    expect(res.laterCommits).toEqual(expect.arrayContaining([r1, r2]));
    expect(res.laterCommits).not.toContain(merge);
  });

  it("answers history_unreadable when the ancestry check of a matching parent fails", async () => {
    await mergeDiscardingOneSide();
    const before = snapshot();
    childProcessFlags.failMergeBase = true;
    const res = await restore();
    childProcessFlags.failMergeBase = false;
    expect(res.ok).toBe(false);
    expect(res.status).toBe("needs_po_arch");
    expect(res.cause).toBe("history_unreadable");
    expect(snapshot()).toEqual(before);
  });
});

describe("restore_approved_story — refinement type lists", () => {
  it("REFINEMENT_TYPES and SUGGESTED_REFINEMENT_TYPES contain restore_approved_story", () => {
    expect(REFINEMENT_TYPES).toContain("restore_approved_story");
    expect(SUGGESTED_REFINEMENT_TYPES).toContain("restore_approved_story");
  });
});
