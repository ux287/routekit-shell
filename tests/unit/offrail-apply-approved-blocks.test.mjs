// backlog.feat.offrail-apply-approved-blocks: rks_guardrails_apply_blocks writes a story's approved blocks inside the
// caller's own off-rail session. Git fixtures are temp repos and every spawnSync passes timeout:. Block markers,
// headings and code fences are built from parts, so this source can sit inside a story note's create block.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// Read deliberately: AC14 asks for exactly one guardrails.apply_blocks event per call, observed on this stub's emit
// calls (VERDICTS entry in telemetry-global-mock-triage).
import { ensureTelemetryStorage } from "@routekit/telemetry";
import {
  guardrailsApplyBlocks,
  applyBlocksProtectedPath,
  readApprovedCreateBlocks,
  checkApprovedBlockConformance,
} from "../../packages/mcp-rks/src/server/guardrails-audit.mjs";
import { approvedCreateBlocks } from "../helpers/approved-edit-block.mjs";
import { COMMON_TOOL_NAMES, STATE_BYPASS_TOOL_NAMES, UNPROTECTED_TOOL_NAMES } from "../../packages/mcp-rks/src/shared/admission-table.mjs";
import { isProtectedTool, requireToken } from "../../packages/mcp-rks/src/shared/governor-token.mjs";
import { REMOTE_LANE_TOOLS } from "../../packages/mcp-rks/src/shared/lane-policy.mjs";
import { CHILD_RKS_ALLOW_TOOLS, CHILD_RKS_PROMPT_TOOLS } from "../../packages/cli/src/project/child-permissions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const AUDIT_SRC = read("packages/mcp-rks/src/server/guardrails-audit.mjs");
const SERVER_SRC = read("packages/mcp-rks/src/server.mjs");
const GOV_SRC = read("packages/mcp-rks/src/server/handlers/governance.mjs");
const TOOL = "rks_guardrails_apply_blocks";
const STORY = "backlog.feat.apply-blocks-fixture";
const PROJECT = "apply-fixture";
const ZERO = "0".repeat(40);
const BASE = "line one\nline two\nline three\n";
const APPROVED = "line one\nline 2\nline three\n";
const AT = "@".repeat(2);
const MARK = { search: `${AT}SEARCH`, replace: `${AT}REPLACE`, end: `${AT}END` };
const heading = (p) => ["#".repeat(3), p].join(" ");
const editBlock = (p, search, replace) => [heading(p), MARK.search, search, MARK.replace, replace, MARK.end, ""].join("\n");
const createBlock = (p, written) => approvedCreateBlocks([{ path: p, written }]);
const NEW_AND_EDIT = [{ path: "new.txt", op: "create" }, { path: "edit.txt", op: "edit" }];
const newAndEditBody = () => [createBlock("new.txt", "fresh\n"), editBlock("edit.txt", "line two", "line 2")].join("\n");
const fixtureDirs = [];

const git = (cwd, ...args) =>
  spawnSync("git", ["-c", "user.email=qa@example.invalid", "-c", "user.name=qa", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", timeout: 15_000 });

function put(dir, rel, text, mode) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  if (mode !== undefined) fs.chmodSync(abs, mode);
}

function noteText(targets, body) {
  return [
    "---",
    `id: "${STORY}"`,
    'title: "apply blocks fixture"',
    'phase: "arch-approved"',
    "targetFiles:",
    ...targets.flatMap((t) => [`  - path: "${t.path}"`, `    op: "${t.op}"`]),
    "---",
    "",
    "Target Files",
    "",
    body,
    "",
  ].join("\n");
}

/**
 * A temp repo whose base commit holds `tracked` and (unless commitNote is false) the story note, then an off-rail
 * session: the scope file (allowedFiles = scope, or every target path) and the session log naming the base commit
 * (or headCommit) as the session start commit. `after` runs after the commit and before the session files.
 */
function makeSession({
  tracked = { "edit.txt": BASE },
  modes = {},
  targets = [{ path: "edit.txt", op: "edit" }],
  body = editBlock("edit.txt", "line two", "line 2"),
  scope = null,
  session = true,
  scopeFile = true,
  commitNote = true,
  headCommit = null,
  after = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apply-blocks-"));
  fixtureDirs.push(dir);
  const init = git(dir, "init", "-q");
  if (init.status !== 0) throw new Error(`fixture git init failed: ${init.stderr}`);
  put(dir, "fixture.txt", "fixture\n");
  for (const [rel, text] of Object.entries(tracked)) put(dir, rel, text, modes[rel]);
  if (commitNote) put(dir, `notes/${STORY}.md`, noteText(targets, body));
  git(dir, "add", "-f", ".");
  const committed = git(dir, "commit", "-q", "-m", "base");
  if (committed.status !== 0) throw new Error(`fixture commit failed: ${committed.stderr}`);
  const head = git(dir, "rev-parse", "HEAD").stdout.trim();
  if (!commitNote) put(dir, `notes/${STORY}.md`, noteText(targets, body));
  if (after) after(dir);
  const allowedFiles = scope ?? targets.map((t) => t.path);
  if (scopeFile) put(dir, ".rks/active-scope.json", `${JSON.stringify({ writeMode: "scoped", problemId: STORY, allowedFiles })}\n`);
  if (session) {
    const start = { sessionId: "sess-apply", startedAt: new Date().toISOString(), headCommit: headCommit ?? head, problemId: STORY, branch: "main", reason: "fixture" };
    put(dir, ".rks/guardrails-off-sessions.jsonl", `${JSON.stringify(start)}\n`);
  }
  return { dir, head };
}

const ownerLease = () => ({ status: "held", holderKey: "offrail:fixture", store: "disk", offRail: true });
const apply = (dir, deps = {}, token = "tok") => guardrailsApplyBlocks(dir, { projectId: PROJECT, token }, { checkLease: ownerLease, ...deps });
const text = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const modeOf = (dir, rel) => fs.statSync(path.join(dir, rel)).mode & 0o777;
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const byPath = (list) => [...list].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const applyEvents = () => ensureTelemetryStorage("/x").emit.mock.calls.filter((c) => c[0] === "guardrails.apply_blocks");

/** Every path outside .git (directories included) with its mode and bytes, plus the HEAD commit. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      const rel = path.relative(dir, abs);
      if (rel === ".git") continue;
      if (e.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(abs);
      } else {
        const body = e.isSymbolicLink() ? fs.readlinkSync(abs) : fs.readFileSync(abs, "hex");
        out[rel] = `${(fs.lstatSync(abs).mode & 0o777).toString(8)}:${body}`;
      }
    }
  };
  walk(dir);
  out["HEAD commit"] = git(dir, "rev-parse", "HEAD").stdout.trim();
  return out;
}

beforeEach(() => {
  vi.stubEnv("DENDRON_VAULT_PATH", "");
  vi.stubEnv("ROUTEKIT_NOTES_DIR", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of fixtureDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("rks_guardrails_apply_blocks", () => {
  it("AC1 is advertised with projectId as its only property, has a projectId-only zod schema and schema-map entry, and is registered by the governance handlers", () => {
    const at = SERVER_SRC.indexOf(`name: "${TOOL}",`);
    const entry = at === -1 ? "" : SERVER_SRC.slice(at, SERVER_SRC.indexOf('name: "', at + 6));
    const propsStart = entry.indexOf("properties: {");
    const props = propsStart === -1 ? "" : entry.slice(propsStart + "properties: {".length, entry.indexOf("required:"));
    const golden = JSON.parse(read("tests/integration/fixtures/mcp-surface.golden.json"));
    const listed = golden.tools.find((t) => t.name === TOOL);
    expect(at).toBeGreaterThan(-1);
    expect([...props.matchAll(/(\w+): \{/g)].map((m) => m[1])).toEqual(["projectId"]);
    expect(entry).toContain('required: ["projectId"]');
    expect(listed ? [Object.keys(listed.inputSchema.properties).sort(), listed.inputSchema.required] : null).toEqual([["_governorToken", "projectId"], ["projectId"]]);
    expect(SERVER_SRC).toMatch(/const guardrailsApplyBlocksSchema = z\.object\(\{\s*projectId: z\.string\(\),\s*\}\);/);
    expect(SERVER_SRC).toContain(`${TOOL}: guardrailsApplyBlocksSchema,`);
    expect(GOV_SRC).toContain(`registerHandler("${TOOL}", async (cleanArgs, ctx) => {`);
    expect(GOV_SRC).toContain("guardrailsApplyBlocksSchema.parse(cleanArgs)");
  });

  it("AC2 is admitted in the common and state-bypass lists, is protected, refuses a tokenless call and is not on the remote lane", () => {
    expect([
      [...COMMON_TOOL_NAMES].includes(TOOL),
      [...STATE_BYPASS_TOOL_NAMES].includes(TOOL),
      [...UNPROTECTED_TOOL_NAMES].includes(TOOL),
      isProtectedTool(TOOL),
      REMOTE_LANE_TOOLS.has(TOOL),
    ]).toEqual([true, true, false, true, false]);
    expect(requireToken(undefined, TOOL)).toMatchObject({ ok: false, error: "unauthorized" });
  });

  it("AC3 refuses without an off-rail session, without lease ownership and without a scope, writing nothing", async () => {
    const noSession = makeSession({ session: false });
    const notOwner = makeSession();
    const leaseThrows = makeSession();
    const noScope = makeSession({ scopeFile: false });
    const emptyScope = makeSession({ scope: [] });
    const fixtures = [noSession, notOwner, leaseThrows, noScope, emptyScope];
    const before = fixtures.map((f) => snapshot(f.dir));
    const throwingLease = () => {
      throw new Error("lease store unreadable");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let results = [];
    let warnings = [];
    try {
      results = [
        await apply(noSession.dir),
        await apply(notOwner.dir, { checkLease: () => ({ status: "held", holderKey: "other", store: "disk", offRail: false }) }),
        await apply(notOwner.dir, {}, null),
        await apply(leaseThrows.dir, { checkLease: throwingLease }),
        await apply(noScope.dir),
        await apply(emptyScope.dir),
      ];
      warnings = warn.mock.calls.map((c) => String(c[0]));
    } finally {
      warn.mockRestore();
    }
    expect(results.map((r) => [r.ok, r.reason, r.written, "leaseCheckError" in r])).toEqual([
      [false, "no_active_offrail_session", [], false],
      [false, "not_off_rail_owner", [], false],
      [false, "not_off_rail_owner", [], false],
      [false, "lease_check_failed", [], true],
      [false, "no_scope", [], false],
      [false, "no_scope", [], false],
    ]);
    expect(results[3].leaseCheckError).toBe("lease store unreadable");
    expect(results[3].message).toContain("could not be checked");
    expect(results[3].message).not.toContain("does not hold the project lease");
    expect(warnings.filter((w) => w.includes("lease store unreadable"))).toHaveLength(1);
    expect(fixtures.map((f) => snapshot(f.dir))).toEqual(before);
  });

  it("AC3 refuses approved_block_source_unavailable with the reader's source and error, writing nothing", async () => {
    const untracked = makeSession({ commitNote: false });
    const unknownCommit = makeSession({ headCommit: ZERO });
    const cases = [{ fx: untracked, commit: untracked.head }, { fx: unknownCommit, commit: ZERO }];
    const rows = [];
    const warned = [];
    for (const c of cases) {
      const before = snapshot(c.fx.dir);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let res;
      try {
        res = await apply(c.fx.dir);
        warned.push(warn.mock.calls.map((call) => String(call[0])).filter((w) => w.includes("approved_block_source_unavailable")).length);
      } finally {
        warn.mockRestore();
      }
      const reader = readApprovedCreateBlocks(c.fx.dir, { problemId: STORY, headCommit: c.commit });
      rows.push({
        observed: { ok: res.ok, reason: res.reason, readerOk: reader.ok, same: JSON.stringify(snapshot(c.fx.dir)) === JSON.stringify(before) },
        got: [res.approvedBlockSource, res.approvedBlockSourceError, "approvedBlockSourceError" in res],
        want: [reader.source, reader.error ? reader.error : undefined, Boolean(reader.error)],
      });
    }
    const refused = { ok: false, reason: "approved_block_source_unavailable", readerOk: false, same: true };
    expect(rows.map((r) => r.observed)).toEqual([refused, refused]);
    expect(rows.map((r) => r.got)).toEqual(rows.map((r) => r.want));
    expect(rows[0].got[0]).toEqual({ notePath: `notes/${STORY}.md`, commit: untracked.head, cause: "note_not_tracked" });
    expect(warned).toEqual([1, 1]);
  });

  it("AC3 refuses no_approved_targets when the story has no create or edit target, writing nothing", async () => {
    const fx = makeSession({ tracked: { "gone.txt": "bye\n" }, targets: [{ path: "gone.txt", op: "delete" }], body: "" });
    const before = snapshot(fx.dir);
    const res = await apply(fx.dir);
    expect([res.ok, res.reason, res.problemId, res.written]).toEqual([false, "no_approved_targets", STORY, []]);
    expect(snapshot(fx.dir)).toEqual(before);
  });

  it("AC4 writes from the story note as committed at the session start commit, not the working-tree note", async () => {
    const fx = makeSession();
    const rewritten = noteText([{ path: "edit.txt", op: "edit" }], editBlock("edit.txt", "line two", "line TWO from the working tree"));
    put(fx.dir, `notes/${STORY}.md`, rewritten);
    const res = await apply(fx.dir);
    expect([res.ok, res.written]).toEqual([true, [{ path: "edit.txt", op: "edit" }]]);
    expect(text(fx.dir, "edit.txt")).toBe(APPROVED);
    expect(text(fx.dir, `notes/${STORY}.md`)).toBe(rewritten);
  });

  it("AC5 refuses an out-of-scope target and an unresolvable target and ignores an op delete target", async () => {
    const fx = makeSession({
      tracked: { "edit.txt": BASE, "out.txt": BASE, "gone.txt": "bye\n" },
      targets: [
        { path: "edit.txt", op: "edit" },
        { path: "out.txt", op: "edit" },
        { path: "sub/../edit.txt", op: "edit" },
        { path: "gone.txt", op: "delete" },
      ],
      body: [editBlock("edit.txt", "line two", "line 2"), editBlock("out.txt", "line two", "line 2")].join("\n"),
      scope: ["edit.txt"],
    });
    const before = snapshot(fx.dir);
    const res = await apply(fx.dir);
    expect({ ok: res.ok, reason: res.reason, refusals: byPath(res.refusals), written: res.written }).toEqual({
      ok: false,
      reason: "targets_refused",
      refusals: [
        { path: "out.txt", op: "edit", reason: "not_in_scope" },
        { path: "sub/../edit.txt", op: "edit", reason: "path_unresolvable" },
      ],
      written: [],
    });
    expect(snapshot(fx.dir)).toEqual(before);
  });

  it("AC5 skips every protected path with protected_path and never writes it", async () => {
    const PROTECTED = [".claude/settings.json", "CLAUDE.md", "docs/.Rks/notes.txt", ".env.local", "sub/.MCP.json", ".routekit/hooks/x.mjs", "lib/.GIT/x.txt", "docs/claude.MD"];
    const fx = makeSession({
      targets: [{ path: "edit.txt", op: "edit" }, ...PROTECTED.map((p) => ({ path: p, op: "create" }))],
      body: [createBlock(".claude/settings.json", "{}\n"), createBlock("docs/claude.MD", "doc\n"), editBlock("edit.txt", "line two", "line 2")].join("\n"),
    });
    const res = await apply(fx.dir);
    expect({ ok: res.ok, written: res.written, skipped: byPath(res.skipped) }).toEqual({
      ok: true,
      written: [{ path: "edit.txt", op: "edit" }],
      skipped: byPath(PROTECTED.map((p) => ({ path: p, op: "create", reason: "protected_path" }))),
    });
    expect(PROTECTED.filter((p) => exists(fx.dir, p))).toEqual([]);
    const plain = ["src/env.js", "docs/claude.md.txt", "a/b.rks.txt", "x.env", "edit.txt"];
    expect([PROTECTED.every((p) => applyBlocksProtectedPath(p)), plain.some((p) => applyBlocksProtectedPath(p)), applyBlocksProtectedPath(null)]).toEqual([true, false, true]);
  });

  it("AC6 applies each non-identity block in story order by slicing and preserves the file mode", async () => {
    const fx = makeSession({
      modes: { "edit.txt": 0o755 },
      body: [editBlock("edit.txt", "line two", "line $& 2"), editBlock("edit.txt", "line three", "line 3")].join("\n"),
    });
    const res = await apply(fx.dir);
    expect([res.ok, res.written]).toEqual([true, [{ path: "edit.txt", op: "edit" }]]);
    expect(text(fx.dir, "edit.txt")).toBe("line one\nline $& 2\nline 3\n");
    expect(modeOf(fx.dir, "edit.txt")).toBe(0o755);
  });

  it("AC6 refuses unusable blocks and a mode change, and skips a base with a carriage return, writing nothing", async () => {
    const fx = makeSession({
      tracked: { "a.txt": BASE, "b.txt": "dup\ndup\n", "c.txt": BASE, "d.txt": "x\r\ny\r\n", "e.txt": BASE },
      targets: ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map((p) => ({ path: p, op: "edit" })),
      body: [editBlock("a.txt", "no such line", "x"), editBlock("b.txt", "dup", "one"), editBlock("d.txt", "y", "z"), editBlock("e.txt", "line two", "line 2")].join("\n"),
      after: (dir) => fs.chmodSync(path.join(dir, "e.txt"), 0o755),
    });
    const before = snapshot(fx.dir);
    const res = await apply(fx.dir);
    expect({ ok: res.ok, reason: res.reason, refusals: byPath(res.refusals), skipped: res.skipped }).toEqual({
      ok: false,
      reason: "targets_refused",
      refusals: [
        { path: "a.txt", op: "edit", reason: "search_not_found" },
        { path: "b.txt", op: "edit", reason: "search_ambiguous" },
        { path: "c.txt", op: "edit", reason: "no_approved_edit" },
        { path: "e.txt", op: "edit", reason: "mode_differs" },
      ],
      skipped: [{ path: "d.txt", op: "edit", reason: "base_has_carriage_return" }],
    });
    expect(snapshot(fx.dir)).toEqual(before);
  });

  it("AC7 creates an absent create target with the normalised block, one trailing newline, mode 0644 and its parent directories", async () => {
    const fx = makeSession({ targets: [{ path: "deep/dir/new.txt", op: "create" }], body: createBlock("deep/dir/new.txt", "alpha\nbeta\n\n\n") });
    const res = await apply(fx.dir);
    expect([res.ok, res.written]).toEqual([true, [{ path: "deep/dir/new.txt", op: "create" }]]);
    expect(fs.readFileSync(path.join(fx.dir, "deep/dir/new.txt"), "hex")).toBe(Buffer.from("alpha\nbeta\n", "utf8").toString("hex"));
    expect(modeOf(fx.dir, "deep/dir/new.txt")).toBe(0o644);
    expect(fs.statSync(path.join(fx.dir, "deep/dir")).isDirectory()).toBe(true);
  });

  it("AC7 refuses a create target present at the session start commit and a create target with no block", async () => {
    const fx = makeSession({
      tracked: { "base.txt": "already here\n" },
      targets: [{ path: "base.txt", op: "create" }, { path: "nob.txt", op: "create" }],
      body: "",
    });
    const before = snapshot(fx.dir);
    const res = await apply(fx.dir);
    expect({ ok: res.ok, reason: res.reason, refusals: byPath(res.refusals) }).toEqual({
      ok: false,
      reason: "targets_refused",
      refusals: [
        { path: "base.txt", op: "create", reason: "create_target_exists_at_session_start" },
        { path: "nob.txt", op: "create", reason: "no_approved_block" },
      ],
    });
    expect(snapshot(fx.dir)).toEqual(before);
  });

  it("AC8 reports already-applied targets on a second call and refuses a target that differs from both base and approved content", async () => {
    const fx = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody() });
    const first = await apply(fx.dir);
    const second = await apply(fx.dir);
    put(fx.dir, "edit.txt", "something else\n");
    put(fx.dir, "new.txt", "tampered\n");
    const third = await apply(fx.dir);
    expect([first.ok, first.written.length]).toEqual([true, 2]);
    expect({ ok: second.ok, written: second.written, alreadyApplied: second.alreadyApplied }).toEqual({ ok: true, written: [], alreadyApplied: ["new.txt", "edit.txt"] });
    expect({ ok: third.ok, reason: third.reason, refusals: byPath(third.refusals) }).toEqual({
      ok: false,
      reason: "targets_refused",
      refusals: [
        { path: "edit.txt", op: "edit", reason: "worktree_differs_from_base" },
        { path: "new.txt", op: "create", reason: "worktree_differs_from_base" },
      ],
    });
    expect([text(fx.dir, "edit.txt"), text(fx.dir, "new.txt")]).toEqual(["something else\n", "tampered\n"]);
  });

  it("AC9 plans every target first and, when any is refused, lists every refusal and writes nothing", async () => {
    const fx = makeSession({
      tracked: { "edit.txt": BASE, "out.txt": BASE, "miss.txt": BASE },
      targets: [...NEW_AND_EDIT, { path: "out.txt", op: "edit" }, { path: "miss.txt", op: "edit" }],
      body: [newAndEditBody(), editBlock("out.txt", "line two", "line 2"), editBlock("miss.txt", "no such line", "x")].join("\n"),
      scope: ["new.txt", "edit.txt", "miss.txt"],
    });
    const before = snapshot(fx.dir);
    const writeFile = vi.fn((...args) => fs.writeFileSync(...args));
    const res = await apply(fx.dir, { writeFile });
    expect({ ok: res.ok, reason: res.reason, refusals: byPath(res.refusals), written: res.written }).toEqual({
      ok: false,
      reason: "targets_refused",
      refusals: [
        { path: "miss.txt", op: "edit", reason: "search_not_found" },
        { path: "out.txt", op: "edit", reason: "not_in_scope" },
      ],
      written: [],
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(snapshot(fx.dir)).toEqual(before);
  });

  it("AC10 writes through exclusive temporary files and rolls every write back when a write throws", async () => {
    const fx = makeSession({
      tracked: { "a.txt": BASE, "b.txt": BASE },
      modes: { "a.txt": 0o755 },
      targets: [{ path: "nd/new.txt", op: "create" }, { path: "a.txt", op: "edit" }, { path: "b.txt", op: "edit" }],
      body: [createBlock("nd/new.txt", "fresh\n"), editBlock("a.txt", "line two", "line 2"), editBlock("b.txt", "line two", "line 2")].join("\n"),
    });
    const before = snapshot(fx.dir);
    let calls = 0;
    const writeFile = vi.fn((...args) => {
      calls += 1;
      if (calls === 3) throw new Error("disk full");
      return fs.writeFileSync(...args);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let res;
    let warnings = [];
    try {
      res = await apply(fx.dir, { writeFile });
      warnings = warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks"));
    } finally {
      warn.mockRestore();
    }
    const after = snapshot(fx.dir);
    expect({ ok: res.ok, reason: res.reason, writeFailure: res.writeFailure, rolledBack: res.rolledBack, rollbackFailures: res.rollbackFailures, written: res.written }).toEqual({
      ok: false,
      reason: "write_failed",
      writeFailure: { path: "b.txt", error: "disk full" },
      rolledBack: true,
      rollbackFailures: [],
      written: [],
    });
    expect(writeFile.mock.calls.map((c) => [path.relative(fx.dir, path.dirname(c[0])), c[2]?.flag])).toEqual([["nd", "wx"], ["", "wx"], ["", "wx"]]);
    expect(Object.keys(after).filter((k) => k.includes(".rks-apply-"))).toEqual([]);
    expect(after).toEqual(before);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("write_failed");
    expect(warnings[0]).toContain("disk full");
    expect(warnings[0]).not.toContain("Rollback failed");
    expect(warnings[0]).not.toContain("could not be removed");
  });

  it("AC10 reports and logs a temporary file it could not remove, naming it once", async () => {
    const fx = makeSession({ tracked: { "a.txt": BASE }, targets: [{ path: "a.txt", op: "edit" }], body: editBlock("a.txt", "line two", "line 2") });
    // The write leaves a directory where its temporary file would be, so removing that temporary file fails.
    const writeFile = vi.fn((tmp) => {
      fs.mkdirSync(tmp);
      throw new Error("disk full");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let res;
    let warnings = [];
    try {
      res = await apply(fx.dir, { writeFile });
      warnings = warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks"));
    } finally {
      warn.mockRestore();
    }
    expect({ ok: res.ok, reason: res.reason, rolledBack: res.rolledBack, leftBehindCount: res.leftBehind?.length }).toEqual({ ok: false, reason: "write_failed", rolledBack: true, leftBehindCount: 1 });
    expect(res.leftBehind[0].path).toContain(".rks-apply-");
    expect(text(fx.dir, "a.txt")).toBe(BASE);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("write_failed");
    expect(warnings[0]).toContain("could not be removed");
    expect(warnings[0]).toContain(`${res.leftBehind[0].path} (${res.leftBehind[0].error})`);
  });

  it("AC11 rolls back on a failed or throwing conformance check and reports ok only after the real check passes", async () => {
    const divergent = { ok: false, haltReason: "approved_block_divergence", divergentFiles: [{ path: "edit.txt", op: "edit", reason: "content_differs" }] };
    const failing = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody() });
    const failingBefore = snapshot(failing.dir);
    const throwing = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody() });
    const throwingBefore = snapshot(throwing.dir);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let resFailing;
    let resThrowing;
    const warnings = [];
    try {
      resFailing = await apply(failing.dir, { checkConformance: () => divergent });
      warnings.push(warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks")));
      warn.mockClear();
      resThrowing = await apply(throwing.dir, {
        checkConformance: () => {
          throw new Error("conformance boom");
        },
      });
      warnings.push(warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks")));
    } finally {
      warn.mockRestore();
    }
    const passing = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody() });
    const spy = vi.fn((root, opts) => checkApprovedBlockConformance(root, opts));
    const resPassing = await apply(passing.dir, { checkConformance: spy });
    expect({ ok: resFailing.ok, reason: resFailing.reason, conformance: resFailing.conformance, rolledBack: resFailing.rolledBack, written: resFailing.written }).toEqual({
      ok: false,
      reason: "post_write_conformance_failed",
      conformance: divergent,
      rolledBack: true,
      written: [],
    });
    expect(snapshot(failing.dir)).toEqual(failingBefore);
    expect({ ok: resThrowing.ok, reason: resThrowing.reason, rolledBack: resThrowing.rolledBack }).toEqual({ ok: false, reason: "post_write_conformance_failed", rolledBack: true });
    expect(resThrowing.conformance).toMatchObject({ check: "approved_block_conformance", error: "conformance boom" });
    expect(snapshot(throwing.dir)).toEqual(throwingBefore);
    expect(spy.mock.calls.map((c) => c[1])).toEqual([{ problemId: STORY, headCommit: passing.head, changedPaths: ["new.txt", "edit.txt"] }]);
    expect([spy.mock.results[0]?.value?.ok, resPassing.ok]).toEqual([true, true]);
    expect(warnings.map((w) => w.length)).toEqual([1, 1]);
    expect(warnings[0][0]).toContain("post_write_conformance_failed");
    expect(warnings[0][0]).toContain("approved_block_divergence");
    expect(warnings[0][0]).not.toContain("Rollback failed");
    expect(warnings[1][0]).toContain("post_write_conformance_failed");
    expect(warnings[1][0]).toContain("conformance boom");
  });

  it("AC12 reports written, alreadyApplied and skipped on success, before any write and after a failed rollback", async () => {
    const ok = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody() });
    const resOk = await apply(ok.dir);
    const refused = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody(), scope: ["edit.txt"] });
    const resRefused = await apply(refused.dir);
    const stuck = makeSession({ targets: [{ path: "nd/new.txt", op: "create" }, { path: "edit.txt", op: "edit" }], body: [createBlock("nd/new.txt", "fresh\n"), editBlock("edit.txt", "line two", "line 2")].join("\n") });
    // The check swaps the created file for a directory, so unlinking it during the rollback fails.
    const blockRollback = (root) => {
      fs.rmSync(path.join(root, "nd", "new.txt"));
      fs.mkdirSync(path.join(root, "nd", "new.txt"));
      return { ok: false, haltReason: "approved_block_divergence", divergentFiles: [] };
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let resStuck;
    let stuckWarnings = [];
    try {
      resStuck = await apply(stuck.dir, { checkConformance: blockRollback });
      stuckWarnings = warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks"));
    } finally {
      warn.mockRestore();
    }
    expect({ ok: resOk.ok, written: resOk.written, alreadyApplied: resOk.alreadyApplied, skipped: resOk.skipped }).toEqual({
      ok: true,
      written: [{ path: "new.txt", op: "create" }, { path: "edit.txt", op: "edit" }],
      alreadyApplied: [],
      skipped: [],
    });
    expect({ reason: resRefused.reason, written: resRefused.written, alreadyApplied: resRefused.alreadyApplied, skipped: resRefused.skipped }).toEqual({
      reason: "targets_refused",
      written: [],
      alreadyApplied: [],
      skipped: [],
    });
    expect({ ok: resStuck.ok, reason: resStuck.reason, rolledBack: resStuck.rolledBack }).toEqual({ ok: false, reason: "post_write_conformance_failed", rolledBack: false });
    expect(resStuck.written).toEqual(resStuck.rollbackFailures.map((f) => f.path));
    expect(resStuck.written).toContain("nd/new.txt");
    expect(text(stuck.dir, "edit.txt")).toBe(BASE);
    expect(stuckWarnings).toHaveLength(1);
    expect(stuckWarnings[0]).toContain("post_write_conformance_failed");
    expect(stuckWarnings[0]).toContain("Rollback failed");
    expect(stuckWarnings[0]).toContain("nd/new.txt");
    for (const f of resStuck.rollbackFailures) expect(stuckWarnings[0]).toContain(`${f.path} (${f.error})`);
  });

  it("AC13 stages, commits and pushes nothing and changes only the target files", async () => {
    const fx = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody() });
    const kept = () => ({
      scope: text(fx.dir, ".rks/active-scope.json"),
      log: text(fx.dir, ".rks/guardrails-off-sessions.jsonl"),
      note: text(fx.dir, `notes/${STORY}.md`),
      branch: git(fx.dir, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim(),
      refs: git(fx.dir, "for-each-ref", "--format=%(refname) %(objectname)").stdout,
      head: git(fx.dir, "rev-parse", "HEAD").stdout.trim(),
    });
    const before = kept();
    const res = await apply(fx.dir);
    const status = git(fx.dir, "status", "--porcelain", "--untracked-files=all").stdout.split("\n").filter(Boolean).filter((l) => !l.startsWith("?? .rks/")).sort();
    expect(res.ok).toBe(true);
    expect(git(fx.dir, "diff", "--cached", "--name-only").stdout).toBe("");
    expect(status).toEqual([" M edit.txt", "?? new.txt"]);
    expect(kept()).toEqual({ ...before, head: fx.head });
  });

  it("AC14 emits exactly one guardrails.apply_blocks event per call and a telemetry failure leaves the result unchanged", async () => {
    const refusedFx = makeSession({ session: false });
    const okFx = makeSession({ targets: NEW_AND_EDIT, body: newAndEditBody() });
    const start = applyEvents().length;
    await apply(refusedFx.dir);
    const afterRefused = applyEvents().length;
    await apply(okFx.dir);
    const events = applyEvents();
    expect([afterRefused - start, events.length - afterRefused]).toEqual([1, 1]);
    expect(events.slice(start).map((c) => [c[1], c[2]])).toEqual([
      [PROJECT, { ok: false, reason: "no_active_offrail_session", problemId: null, writtenCount: 0, alreadyAppliedCount: 0, skippedCount: 0, refusalCount: 0, rolledBack: null }],
      [PROJECT, { ok: true, reason: null, problemId: STORY, writtenCount: 2, alreadyAppliedCount: 0, skippedCount: 0, refusalCount: 0, rolledBack: null }],
    ]);
    const normal = await apply(refusedFx.dir);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ensureTelemetryStorage("/x").emit.mockImplementationOnce(() => {
      throw new Error("telemetry down");
    });
    const failing = await apply(refusedFx.dir);
    const warned = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(failing).toEqual(normal);
    expect(warned.filter((w) => w.includes("guardrails_apply_blocks") && w.includes("telemetry down"))).toHaveLength(1);
    // A lease result whose status getter throws makes the body throw: one event with reason "threw", one warning, and
    // the same error rethrown.
    const throwingFx = makeSession();
    const boom = new Error("lease result unreadable");
    const badLease = () => ({
      get status() {
        throw boom;
      },
    });
    const beforeThrow = applyEvents().length;
    const warnThrow = vi.spyOn(console, "warn").mockImplementation(() => {});
    let caught = null;
    let threwWarnings = [];
    try {
      await apply(throwingFx.dir, { checkLease: badLease });
    } catch (err) {
      caught = err;
    } finally {
      threwWarnings = warnThrow.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks"));
      warnThrow.mockRestore();
    }
    expect(caught).toBe(boom);
    expect(applyEvents().slice(beforeThrow).map((c) => c[2])).toEqual([
      { ok: false, reason: "threw", problemId: null, writtenCount: 0, alreadyAppliedCount: 0, skippedCount: 0, refusalCount: 0, rolledBack: null },
    ]);
    expect(threwWarnings).toHaveLength(1);
    expect(threwWarnings[0]).toContain("lease result unreadable");
  });

  it("AC17 logs a refusal that observed a read error once, logs nothing for a refusal without one, and logs a close failure", async () => {
    const longName = `${"x".repeat(300)}.txt`;
    const unreadable = makeSession({ targets: [{ path: "edit.txt", op: "edit" }, { path: longName, op: "edit" }] });
    const plain = makeSession({ body: editBlock("edit.txt", "no such line", "x") });
    const before = [snapshot(unreadable.dir), snapshot(plain.dir)];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const results = [];
    const warnings = [];
    try {
      results.push(await apply(unreadable.dir));
      warnings.push(warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks")));
      warn.mockClear();
      results.push(await apply(plain.dir));
      warnings.push(warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks")));
    } finally {
      warn.mockRestore();
    }
    const errored = (results[0].refusals ?? []).find((r) => r.path === longName);
    expect([results[0].ok, results[0].reason, errored?.reason, typeof errored?.error]).toEqual([false, "targets_refused", "worktree_unreadable", "string"]);
    expect(warnings[0]).toHaveLength(1);
    expect(warnings[0][0]).toContain("targets_refused");
    expect(warnings[0][0]).toContain(`${longName} (worktree_unreadable: ${errored?.error})`);
    expect([results[1].reason, results[1].refusals]).toEqual(["targets_refused", [{ path: "edit.txt", op: "edit", reason: "search_not_found" }]]);
    expect(warnings[1]).toEqual([]);
    expect([snapshot(unreadable.dir), snapshot(plain.dir)]).toEqual(before);
    // A close failure on the target's own descriptor, after its bytes were read, keeps the result and logs one warning.
    // Only the first close of a descriptor opened on the target throws, and every descriptor is really closed first.
    const closing = makeSession();
    const targetAbs = path.join(closing.dir, "edit.txt");
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const targetFds = new Set();
    let closeThrows = 0;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, ...rest) => {
      const fd = realOpen(p, ...rest);
      if (p === targetAbs) targetFds.add(fd);
      return fd;
    });
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
      const isTarget = targetFds.delete(fd);
      realClose(fd);
      if (isTarget && closeThrows === 0) {
        closeThrows += 1;
        throw new Error("close boom");
      }
    });
    const closeWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let closed;
    let closeWarnings = [];
    try {
      closed = await apply(closing.dir);
      closeWarnings = closeWarn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes("guardrails_apply_blocks"));
    } finally {
      closeSpy.mockRestore();
      openSpy.mockRestore();
      closeWarn.mockRestore();
    }
    expect([closed.ok, closed.reason ?? null, closed.written, closeThrows]).toEqual([true, null, [{ path: "edit.txt", op: "edit" }], 1]);
    expect(text(closing.dir, "edit.txt")).toBe(APPROVED);
    expect(closeWarnings).toHaveLength(1);
    expect(closeWarnings[0]).toContain("edit.txt");
    expect(closeWarnings[0]).toContain("close boom");
  });

  it("AC15 the child allow list holds the tool once and the prompt list does not", () => {
    const id = `mcp__rks__${TOOL}`;
    expect([...CHILD_RKS_ALLOW_TOOLS].filter((t) => t === id)).toHaveLength(1);
    expect(Object.keys(CHILD_RKS_PROMPT_TOOLS)).not.toContain(id);
  });

  it("AC16 guardrailsApplyBlocks sits before guardrailsReviewPreview and the protected helpers are each defined once", () => {
    const applyAt = AUDIT_SRC.indexOf("export async function guardrailsApplyBlocks(");
    const previewAt = AUDIT_SRC.indexOf("export async function guardrailsReviewPreview(");
    const onAt = AUDIT_SRC.indexOf("export async function guardrailsOn(");
    const definitions = [
      "export function checkApprovedBlockConformance(",
      "function approvedEditDivergence(",
      "export function readApprovedCreateBlocks(",
      "export async function guardrailsReviewPreview(",
      "export async function guardrailsOn(",
    ].map((d) => AUDIT_SRC.split(d).length - 1);
    expect(applyAt).toBeGreaterThan(-1);
    expect(previewAt).toBeGreaterThan(applyAt);
    expect(onAt).toBeGreaterThan(previewAt);
    expect(AUDIT_SRC.slice(onAt)).not.toContain("guardrailsApplyBlocks");
    expect(definitions).toEqual([1, 1, 1, 1, 1]);
  });
});

describe("rks_guardrails_apply_blocks — own-path create directive line", () => {
  // backlog.fix.create-block-own-directive-line-not-written: a create fence whose first line is the create directive
  // naming its own target. The directive and the fence are built from parts, so this source never holds either.
  const OWN_DIRECTIVE = ["//", "CREATE", "FILE:"].join(" ");
  const OWN_FENCE = "`".repeat(3);
  const OWN_TARGET = "made/own.txt";
  const ownBody = (lines) => [heading(OWN_TARGET), "", OWN_FENCE, `${OWN_DIRECTIVE} ${OWN_TARGET}`, ...lines, OWN_FENCE, ""].join("\n");
  const ownSession = (lines) => makeSession({ targets: [{ path: OWN_TARGET, op: "create" }], body: ownBody(lines) });
  const conformance = (fx) => checkApprovedBlockConformance(fx.dir, { problemId: STORY, headCommit: fx.head, changedPaths: [OWN_TARGET] });

  it("AC7 the conformance check passes a created file without the leading own-path directive line and halts at line 1 on one that kept it", () => {
    const stripped = ownSession(["alpha", "beta"]);
    const kept = ownSession(["alpha", "beta"]);
    put(stripped.dir, OWN_TARGET, "alpha\nbeta\n");
    put(kept.dir, OWN_TARGET, `${OWN_DIRECTIVE} ${OWN_TARGET}\nalpha\nbeta\n`);
    expect(conformance(stripped)).toEqual({ ok: true, divergentFiles: [] });
    expect(conformance(kept)).toEqual({
      ok: false,
      haltReason: "approved_block_divergence",
      divergentFiles: [{ path: OWN_TARGET, firstDifferingLine: 1, approvedLine: "alpha", shippedLine: `${OWN_DIRECTIVE} ${OWN_TARGET}` }],
    });
  });

  it("AC8 writes an absent create target without the leading own-path directive line of its fence", async () => {
    const fx = ownSession(["alpha", "", "beta"]);
    const res = await apply(fx.dir);
    expect([res.ok, res.written]).toEqual([true, [{ path: OWN_TARGET, op: "create" }]]);
    expect(text(fx.dir, OWN_TARGET)).toBe("alpha\n\nbeta\n");
    expect(text(fx.dir, OWN_TARGET).startsWith(OWN_DIRECTIVE)).toBe(false);
  });

  it("AC9 after that apply the conformance check passes and a second apply reports alreadyApplied", async () => {
    const fx = ownSession(["alpha", "beta"]);
    const first = await apply(fx.dir);
    const check = conformance(fx);
    const second = await apply(fx.dir);
    expect([first.ok, first.written]).toEqual([true, [{ path: OWN_TARGET, op: "create" }]]);
    expect(check).toEqual({ ok: true, divergentFiles: [] });
    expect({ ok: second.ok, reason: second.reason ?? null, written: second.written, alreadyApplied: second.alreadyApplied }).toEqual({ ok: true, reason: null, written: [], alreadyApplied: [OWN_TARGET] });
  });
});
