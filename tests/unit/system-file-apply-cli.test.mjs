import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

// backlog.feat.system-file-signed-apply-rail: routekit system-file apply.
// The bin dispatch test spawns packages/cli/bin/routekit.js with spawnSync and timeout: 15_000.
// guard-approval-verify.mjs, checkGuardClearance and findIncompleteRuns are replaced in-process with vi.mock;
// the trust-anchor loader is never an option of runSystemFileApply. The mocked verifier accepts exactly
// "SIGNED:" + message against the KEYS list the mocked loader returns.
const m = vi.hoisted(() => ({ clearance: null, incomplete: [], anchor: null, keys: null, actual: null }));
vi.mock("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  m.actual = actual;
  return {
    ...actual,
    loadTrustAnchorKeys: vi.fn((ns) => {
      if (typeof m.anchor === "function") return m.anchor(ns);
      if (m.anchor instanceof Error) throw m.anchor;
      return m.keys;
    }),
    loadTrustAnchor: vi.fn(() => { throw new Error("loadTrustAnchor must not be called"); }),
    parseTrustAnchor: vi.fn(() => { throw new Error("parseTrustAnchor must not be called"); }),
    verifyApprovalSignature: vi.fn(({ message, armored, anchorKeys, namespace }) =>
      namespace === "routekit-system-file" && anchorKeys === m.keys && armored === `SIGNED:${message}`),
  };
});
vi.mock("../../packages/mcp-rks/src/shared/guard-review-store.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  checkGuardClearance: vi.fn(() => m.clearance),
}));
vi.mock("../../packages/mcp-rks/src/workflow/exec-state.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  findIncompleteRuns: vi.fn(() => m.incomplete),
}));
vi.mock("../../packages/mcp-rks/src/dendron.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveNotesDir: vi.fn((root) => path.join(root, "notes")),
}));

const verify = await import("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs");
const store = await import("../../packages/mcp-rks/src/shared/guard-review-store.mjs");
const execState = await import("../../packages/mcp-rks/src/workflow/exec-state.mjs");
const { proposeSystemFile, APPROVALS_DIR, PROPOSALS_DIR, recordName } = await import("../../packages/mcp-rks/src/shared/system-file-proposals.mjs");
const { runSystemFileApply, USAGE } = await import("../../packages/cli/src/cli/system-file.js");

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const STORY = "backlog.feat.sfa-fixture";
const GIT_TIMEOUT = 15_000;
const temps = [];

function capture() {
  const events = [];
  return { events, out: { write: (t) => { events.push(["out", String(t)]); return true; } }, text: () => events.filter((e) => e[0] === "out").map((e) => e[1]).join("") };
}

function signer(events, mode = "good") {
  return vi.fn(async ({ message }) => {
    events.push(["sign", message]);
    if (mode === "throw") throw new Error("no touch");
    if (mode === "bogus") return "not a signature";
    if (mode === "other") return `SIGNED:${message}x`;
    return `SIGNED:${message}`;
  });
}

function fixture({ targets = ["CLAUDE.md"], claude = "# rules\n", git = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sfa-"));
  temps.push(root);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), "{}\n");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  const list = targets.map((t) => `  - path: "${t}"\n    op: "edit"`).join("\n");
  fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\nphase: "arch-approved"\narch_verdict: "approved"\ntargetFiles:\n${list}\n---\n\nbody\n`);
  if (claude !== null) fs.writeFileSync(path.join(root, "CLAUDE.md"), claude);
  if (git) {
    for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"], ["add", "-A"], ["commit", "-q", "-m", "base"]]) {
      const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
  }
  return root;
}

function propose(root, content = "# new rules\n", rel = "CLAUDE.md") {
  const res = proposeSystemFile({ projectRoot: root, storyId: STORY, filePath: rel, content });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.proposal;
}

const args = ["system-file", "apply", STORY];
const approvalsExist = (root) => fs.existsSync(path.join(root, APPROVALS_DIR, STORY));
const routekitApproved = (files = ["CLAUDE.md"]) => ({ clear: true, reason: "user_approved", files, projectKind: "routekit" });

beforeEach(() => {
  m.clearance = routekitApproved();
  m.incomplete = [];
  m.anchor = null;
  m.keys = Object.freeze(["fixture-key"]);
  vi.clearAllMocks();
});
afterEach(() => {
  for (const p of temps.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

describe("routekit system-file apply", () => {
  it("re-derives scope and clearance from the story note and refuses before any diff or signer", async () => {
    const root = fixture({ targets: ["CLAUDE.md"] });
    propose(root);
    // The story note drops the path after the proposal was recorded.
    fs.writeFileSync(path.join(root, "notes", `${STORY}.md`), `---\nid: "${STORY}"\narch_verdict: "approved"\ntargetFiles:\n  - path: "src/app.js"\n    op: "edit"\n---\n\nbody\n`);
    let c = capture();
    let sign = signer(c.events);
    expect((await runSystemFileApply({ args, cwd: root, sign, out: c.out })).exitCode).toBe(1);
    expect(c.text()).toContain("path_not_in_target_files");
    expect(c.text()).not.toContain("+++ b/CLAUDE.md");
    expect(sign).not.toHaveBeenCalled();

    const root2 = fixture();
    propose(root2);
    m.clearance = { clear: false, reason: "approval_stale", files: ["CLAUDE.md"], projectKind: "routekit" };
    c = capture();
    sign = signer(c.events);
    expect((await runSystemFileApply({ args, cwd: root2, sign, out: c.out })).exitCode).toBe(1);
    expect(c.text()).toContain("approval_stale");
    expect(sign).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root2, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("in a child applies the same project-kind rule before any diff or signer", async () => {
    const root = fixture({ targets: ["CLAUDE.md", ".claude/settings.json"] });
    m.clearance = { clear: true, reason: "no_guard_files", files: [], projectKind: "child" };
    vi.mocked(store.checkGuardClearance).mockClear();
    // A proposal record for settings written by hand: apply still refuses it.
    const dir = path.join(root, PROPOSALS_DIR, STORY);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, recordName(".claude/settings.json")), JSON.stringify({ storyId: STORY, path: ".claude/settings.json", before: "absent", after: "x", content: "{}\n" }));
    const c = capture();
    const sign = signer(c.events);
    expect((await runSystemFileApply({ args, cwd: root, sign, out: c.out })).exitCode).toBe(1);
    expect(c.text()).toContain("guard_change_in_child");
    expect(sign).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, ".claude", "settings.json"))).toBe(false);
  });

  it("refuses a hand-written environment-file proposal with environment_file in every project kind before any diff or signer", async () => {
    const envs = [".env", "config/.env.local"];
    const kinds = [routekitApproved(envs), { clear: true, reason: "no_guard_files", files: [], projectKind: "child" }];
    const results = [];
    for (const clearance of kinds) {
      for (const rel of envs) {
        const root = fixture({ targets: ["CLAUDE.md", rel] });
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), "# local settings\n");
        // A proposal record written by hand (propose never records one for an environment file).
        const dir = path.join(root, PROPOSALS_DIR, STORY);
        fs.mkdirSync(dir, { recursive: true });
        const before = crypto.createHash("sha256").update("# local settings\n").digest("hex");
        const after = crypto.createHash("sha256").update("# changed\n").digest("hex");
        fs.writeFileSync(path.join(dir, recordName(rel)), JSON.stringify({ storyId: STORY, path: rel, before, after, content: "# changed\n" }));
        m.clearance = clearance;
        const c = capture();
        const sign = signer(c.events);
        const { exitCode } = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
        results.push({
          kind: clearance.projectKind,
          rel,
          exitCode,
          reason: c.text().includes(`${rel} refused (environment_file)`),
          diff: c.text().includes("+++ b/"),
          signed: sign.mock.calls.length,
          bytes: fs.readFileSync(path.join(root, rel), "utf8"),
          approvals: approvalsExist(root),
        });
      }
    }
    expect(results).toEqual(
      ["routekit", "child"].flatMap((kind) =>
        envs.map((rel) => ({ kind, rel, exitCode: 1, reason: true, diff: false, signed: 0, bytes: "# local settings\n", approvals: false }))
      )
    );
  });

  it("refuses while an exec run is incomplete", async () => {
    const root = fixture();
    propose(root);
    m.incomplete = [{ runDir: "/x", runId: "run-1", state: "executing" }];
    const c = capture();
    const sign = signer(c.events);
    expect((await runSystemFileApply({ args, cwd: root, sign, out: c.out })).exitCode).toBe(1);
    expect(c.text()).toContain("run-1");
    expect(sign).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("refuses stale before and mismatched after digests", async () => {
    const root = fixture();
    propose(root);
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "# changed meanwhile\n");
    let c = capture();
    let sign = signer(c.events);
    expect((await runSystemFileApply({ args, cwd: root, sign, out: c.out })).exitCode).toBe(1);
    expect(c.text()).toContain("stale");
    expect(sign).not.toHaveBeenCalled();

    const root2 = fixture();
    propose(root2);
    const file = path.join(root2, PROPOSALS_DIR, STORY, recordName("CLAUDE.md"));
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...rec, content: "# swapped\n" }));
    c = capture();
    sign = signer(c.events);
    expect((await runSystemFileApply({ args, cwd: root2, sign, out: c.out })).exitCode).toBe(1);
    expect(c.text()).toContain("stale");
    expect(sign).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root2, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("refuses a symlink, a dangling symlink or a non-regular target before any diff or signer and names the user's own editor", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sfa-outside-"));
    temps.push(outside);
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# decoy\n");
    const cases = [
      { name: "symlink", reason: "symlink_target", make: (p) => fs.symlinkSync(decoy, p), kept: (st) => st.isSymbolicLink() },
      { name: "dangling", reason: "symlink_target", make: (p) => fs.symlinkSync(path.join(outside, "missing.md"), p), kept: (st) => st.isSymbolicLink() },
      { name: "directory", reason: "not_regular_file", make: (p) => fs.mkdirSync(p), kept: (st) => st.isDirectory() },
    ];
    const results = [];
    for (const kase of cases) {
      const root = fixture({ claude: null });
      const target = path.join(root, "CLAUDE.md");
      kase.make(target);
      // A proposal record written by hand: the target is not a regular file, so before is never compared.
      const dir = path.join(root, PROPOSALS_DIR, STORY);
      fs.mkdirSync(dir, { recursive: true });
      const after = crypto.createHash("sha256").update("# new rules\n").digest("hex");
      fs.writeFileSync(path.join(dir, recordName("CLAUDE.md")), JSON.stringify({ storyId: STORY, path: "CLAUDE.md", before: "absent", after, content: "# new rules\n" }));
      const c = capture();
      const sign = signer(c.events);
      const { exitCode } = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
      results.push({
        name: kase.name,
        exitCode,
        reason: c.text().includes(`CLAUDE.md refused (${kase.reason})`),
        editor: c.text().includes("own editor"),
        diff: c.text().includes("+++ b/"),
        signed: sign.mock.calls.length,
        kept: kase.kept(fs.lstatSync(target)),
        approvals: approvalsExist(root),
      });
    }
    expect(results).toEqual(cases.map((k) => ({ name: k.name, exitCode: 1, reason: true, editor: true, diff: false, signed: 0, kept: true, approvals: false })));
    expect(fs.readFileSync(decoy, "utf8")).toBe("# decoy\n");
    expect(fs.existsSync(path.join(outside, "missing.md"))).toBe(false);
  });

  it("keeps the target's permission bits and refuses a target swapped for a link or a directory during signing, leaving no temp file", async () => {
    const tmpLeft = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"));
    const root = fixture();
    const target = path.join(root, "CLAUDE.md");
    fs.chmodSync(target, 0o640);
    propose(root, "# signed rules\n");
    const c = capture();
    expect((await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out })).exitCode).toBe(0);
    expect(fs.readFileSync(target, "utf8")).toBe("# signed rules\n");
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    expect(tmpLeft(root)).toEqual([]);

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sfa-outside-"));
    temps.push(outside);
    const decoy = path.join(outside, "decoy.md");
    fs.writeFileSync(decoy, "# decoy\n");
    const swaps = [
      { name: "symlink", swap: (p) => fs.symlinkSync(decoy, p), kept: (st) => st.isSymbolicLink() },
      { name: "directory", swap: (p) => fs.mkdirSync(p), kept: (st) => st.isDirectory() },
    ];
    const results = [];
    for (const s of swaps) {
      const r = fixture();
      const t = path.join(r, "CLAUDE.md");
      propose(r, "# signed rules\n");
      const cc = capture();
      // The signer runs after every check and before the write: it swaps the target, then signs validly.
      const sign = vi.fn(async ({ message }) => {
        fs.rmSync(t, { force: true });
        s.swap(t);
        return `SIGNED:${message}`;
      });
      const { exitCode } = await runSystemFileApply({ args, cwd: r, sign, out: cc.out });
      results.push({
        name: s.name,
        exitCode,
        signed: sign.mock.calls.length,
        kept: s.kept(fs.lstatSync(t)),
        tmpLeft: tmpLeft(r),
        approvals: approvalsExist(r),
      });
    }
    expect(results).toEqual(swaps.map((s) => ({ name: s.name, exitCode: 1, signed: 1, kept: true, tmpLeft: [], approvals: false })));
    expect(fs.readFileSync(decoy, "utf8")).toBe("# decoy\n");
  });

  it("writes nothing on any signature that does not verify for routekit-system-file", async () => {
    for (const mode of ["throw", "bogus", "other"]) {
      const root = fixture();
      propose(root);
      const c = capture();
      const sign = signer(c.events, mode);
      expect((await runSystemFileApply({ args, cwd: root, sign, out: c.out })).exitCode, mode).toBe(1);
      expect(sign).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
      expect(approvalsExist(root)).toBe(false);
    }
    const root = fixture();
    propose(root);
    m.keys = Object.freeze(["fixture-key"]);
    const c = capture();
    vi.mocked(verify.verifyApprovalSignature).mockImplementationOnce(() => false);
    expect((await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out })).exitCode).toBe(1);
    expect(vi.mocked(verify.verifyApprovalSignature).mock.calls[0][0].namespace).toBe("routekit-system-file");
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("with no usable trust anchor writes nothing and names the user's own editor", async () => {
    const reasons = ["no_key_enrolled", "anchor_unreadable", "anchor_unsafe", "anchor_malformed"];
    const failures = [];
    for (const reason of reasons) {
      const root = fixture();
      propose(root);
      m.anchor = Object.assign(new Error(`anchor problem ${reason}`), { reason });
      const c = capture();
      const sign = signer(c.events);
      const res = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
      const text = c.text();
      const ok = res.exitCode === 1 && text.includes(reason) && text.includes("own editor") && !text.includes("+++ b/CLAUDE.md")
        && sign.mock.calls.length === 0 && fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8") === "# rules\n";
      if (!ok) failures.push(reason);
    }
    expect(failures).toEqual([]);
    expect(verify.loadTrustAnchorKeys).toHaveBeenCalledTimes(reasons.length);
  });

  it("refuses bad arguments with the usage text and a non-root cwd with the exact not-a-root text before any read, and prints the project root first", async () => {
    const root = fixture();
    propose(root);
    vi.clearAllMocks();
    const bad = [
      ["system-file"],
      ["system-file", "apply"],
      ["system-file", "remove", STORY],
      ["system-file", "apply", STORY, STORY],
      ["system-file", "apply", STORY, "--path=/elsewhere"],
      ["system-file", "apply", STORY, "--project=x"],
      ["system-file", "apply", "not-a-story"],
    ];
    const wrong = [];
    for (const a of bad) {
      const c = capture();
      const res = await runSystemFileApply({ args: a, cwd: root, sign: signer(c.events), out: c.out });
      if (res.exitCode !== 2 || c.text().trim() !== USAGE) wrong.push(a.join(" "));
    }
    expect(wrong).toEqual([]);
    const notRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sfa-notroot-"));
    temps.push(notRoot);
    const c = capture();
    const res = await runSystemFileApply({ args, cwd: notRoot, sign: signer(c.events), out: c.out });
    expect(res.exitCode).toBe(1);
    expect(c.text().trim()).toBe(
      `routekit system-file apply: ${path.resolve(notRoot)} is not an rks project root (no .rks/project.json). Run it from the root of the project that holds ${STORY}.`
    );
    expect(verify.loadTrustAnchorKeys).not.toHaveBeenCalled();
    expect(store.checkGuardClearance).not.toHaveBeenCalled();
    expect(execState.findIncompleteRuns).not.toHaveBeenCalled();
    const ok = capture();
    await runSystemFileApply({ args, cwd: root, sign: signer(ok.events), out: ok.out });
    expect(ok.events[0]).toEqual(["out", `project ${path.resolve(root)}\n`]);
  });

  it("runSystemFileApply takes only args, cwd, sign and out and extra options change nothing", async () => {
    const root = fixture();
    propose(root);
    const elsewhere = fixture();
    const c = capture();
    const res = await runSystemFileApply({
      args,
      cwd: root,
      sign: signer(c.events, "bogus"),
      out: c.out,
      loadAnchor: () => m.keys,
      verify: () => true,
      namespace: "routekit-guard-approval",
      projectRoot: elsewhere,
      anchorPath: "/tmp/anchor",
      message: "x",
    });
    expect(res.exitCode).toBe(1);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
    expect(fs.readFileSync(path.join(elsewhere, "CLAUDE.md"), "utf8")).toBe("# rules\n");
    expect(vi.mocked(verify.verifyApprovalSignature).mock.calls[0][0].namespace).toBe("routekit-system-file");
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/src/cli/system-file.js"), "utf8");
    expect(src).toContain("export async function runSystemFileApply({ args = [], cwd = process.cwd(), sign = sshKeygenSign, out = process.stdout } = {}) {");
    expect(src).not.toMatch(/process\.env/);
  });

  it("an injected signer causes no write without a valid signature over apply's own message", async () => {
    const root = fixture();
    const proposal = propose(root);
    const seen = [];
    const c = capture();
    const sign = vi.fn(async ({ message }) => {
      seen.push(message);
      return "SIGNED:routekit-system-file v1\nstory other\npath CLAUDE.md\nbefore x\nafter y\n";
    });
    expect((await runSystemFileApply({ args, cwd: root, sign, out: c.out })).exitCode).toBe(1);
    expect(seen).toEqual([`routekit-system-file v1\nstory ${STORY}\npath CLAUDE.md\nbefore ${proposal.before}\nafter ${proposal.after}\n`]);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
    expect(approvalsExist(root)).toBe(false);
    const nonString = vi.fn(async () => 42);
    expect((await runSystemFileApply({ args, cwd: root, sign: nonString, out: capture().out })).exitCode).toBe(1);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("a verified apply writes exactly after, records the signature and does not commit", async () => {
    const root = fixture({ git: true });
    const proposal = propose(root, "# signed rules\n");
    const headBefore = spawnSync("git", ["rev-list", "--count", "HEAD"], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT }).stdout;
    const c = capture();
    expect((await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out })).exitCode).toBe(0);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# signed rules\n");
    const rec = JSON.parse(fs.readFileSync(path.join(root, APPROVALS_DIR, STORY, recordName("CLAUDE.md")), "utf8"));
    expect(rec).toMatchObject({ storyId: STORY, path: "CLAUDE.md", before: proposal.before, after: proposal.after });
    expect(rec.signature.startsWith("SIGNED:routekit-system-file v1")).toBe(true);
    const headAfter = spawnSync("git", ["rev-list", "--count", "HEAD"], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT }).stdout;
    expect(headAfter).toBe(headBefore);
  });

  it("shows each diff before signing", async () => {
    const root = fixture();
    propose(root, "# rules\nadded line\n");
    const c = capture();
    await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out });
    const diffAt = c.events.findIndex((e) => e[0] === "out" && e[1].includes("+++ b/CLAUDE.md") && e[1].includes("+added line"));
    const signAt = c.events.findIndex((e) => e[0] === "sign");
    expect(diffAt).toBeGreaterThanOrEqual(0);
    expect(signAt).toBeGreaterThan(diffAt);
  });

  it("prints that the signature is the approval for that file and that chat ship it approves no protected file", async () => {
    const root = fixture();
    const proposal = propose(root);
    const c = capture();
    expect((await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out })).exitCode).toBe(0);
    expect(c.text()).toContain("Your signature is the approval for that file");
    expect(c.text()).toContain('a chat "ship it" approves no protected file');
    expect(c.text().startsWith(`project ${root}`)).toBe(true);
    // After the verified write: the after-content binding, no chat ship it for this file, and
    // routekit ship approve for every other protected file (decision D).
    const appliedAt = c.text().indexOf("Applied CLAUDE.md.");
    expect(appliedAt).toBeGreaterThanOrEqual(0);
    const afterWrite = c.text().slice(appliedAt);
    expect(afterWrite).toContain(`Your signature approves exactly this after content of CLAUDE.md (sha256 ${proposal.after})`);
    expect(afterWrite).toContain('no chat "ship it" is needed for CLAUDE.md');
    expect(afterWrite).toContain("Every other protected file in this story's diff still needs its own signed approval through routekit ship approve");
    expect(afterWrite).toContain('a chat "ship it" is not the approval for any protected file');
  });

  it("the routekit bin dispatches system-file apply", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sfa-bin-"));
    temps.push(cwd);
    const bin = path.join(REPO_ROOT, "packages/cli/bin/routekit.js");
    const usage = spawnSync(process.execPath, [bin, "system-file", "apply"], { cwd, encoding: "utf8", timeout: 15_000 });
    expect(usage.status).toBe(2);
    expect(usage.stdout).toContain(USAGE);
    const notRoot = spawnSync(process.execPath, [bin, "system-file", "apply", STORY], { cwd, encoding: "utf8", timeout: 15_000 });
    expect(notRoot.status).toBe(1);
    expect(notRoot.stdout).toContain("is not an rks project root (no .rks/project.json)");
    const src = fs.readFileSync(bin, "utf8");
    expect(src.indexOf('if (cmd === "system-file") {')).toBeGreaterThan(0);
    expect(src.indexOf('if (cmd === "system-file") {')).toBeLessThan(src.indexOf('if (cmd === "fetch-allowlist") {'));
  }, 60_000);

  it("the default trust-anchor loader is loadTrustAnchorKeys('routekit-system-file') and never loadTrustAnchor or parseTrustAnchor", async () => {
    const root = fixture();
    propose(root);
    const c = capture();
    await runSystemFileApply({ args, cwd: root, sign: signer(c.events), out: c.out });
    expect(verify.loadTrustAnchorKeys).toHaveBeenCalledTimes(1);
    expect(verify.loadTrustAnchorKeys).toHaveBeenCalledWith("routekit-system-file");
    expect(verify.loadTrustAnchor).not.toHaveBeenCalled();
    expect(verify.parseTrustAnchor).not.toHaveBeenCalled();
    const src = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/src/cli/system-file.js"), "utf8");
    expect(src).not.toMatch(/\bloadTrustAnchor\b/);
    expect(src).not.toMatch(/\bparseTrustAnchor\b/);
    expect(runSystemFileApply.length).toBeLessThanOrEqual(1);
  });

  it("an anchor with only a guard-approval line approves no apply and never reaches the signer", async () => {
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const sshStr = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b); const len = Buffer.alloc(4); len.writeUInt32BE(buf.length); return Buffer.concat([len, buf]); };
    const blob = Buffer.concat([sshStr("sk-ssh-ed25519@openssh.com"), sshStr(raw), sshStr("ssh:")]).toString("base64");
    const text = `routekit-guard namespaces="routekit-guard-approval" sk-ssh-ed25519@openssh.com ${blob} fixture\n`;
    expect(m.actual.trustAnchorKeys(text, "routekit-guard-approval")).toHaveLength(1);
    m.anchor = (ns) => m.actual.trustAnchorKeys(text, ns);
    const root = fixture();
    propose(root);
    const c = capture();
    const sign = signer(c.events);
    expect((await runSystemFileApply({ args, cwd: root, sign, out: c.out })).exitCode).toBe(1);
    expect(c.text()).toContain("no_key_enrolled");
    expect(sign).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("a run with no pending proposals refuses before the trust anchor, the story note, the clearance and the incomplete-run check", async () => {
    const root = fixture();
    m.anchor = Object.assign(new Error("anchor problem"), { reason: "no_key_enrolled" });
    const c = capture();
    const sign = signer(c.events);
    const res = await runSystemFileApply({ args, cwd: root, sign, out: c.out });
    expect(res.exitCode).toBe(1);
    expect(c.text()).toContain(`no pending proposals for ${STORY}`);
    expect(c.text()).toContain("rks_system_file_propose");
    expect(c.text()).not.toContain("no_key_enrolled");
    expect(verify.loadTrustAnchorKeys).not.toHaveBeenCalled();
    expect(store.checkGuardClearance).not.toHaveBeenCalled();
    expect(execState.findIncompleteRuns).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it("importing system-file.js reads no anchor, proposal or story note and invokes no signer", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const readSpy = vi.spyOn(fs, "readFileSync");
    const readdirSpy = vi.spyOn(fs, "readdirSync");
    try {
      await import("../../packages/cli/src/cli/system-file.js");
      const touched = [...readSpy.mock.calls, ...readdirSpy.mock.calls].map((call) => String(call[0]));
      for (const p of touched) {
        expect(p).not.toContain("guard-signers");
        expect(p).not.toContain(path.join(".rks", "state"));
        expect(p).not.toMatch(/notes[\\/]backlog\./);
      }
    } finally {
      readSpy.mockRestore();
      readdirSpy.mockRestore();
    }
    const v = await import("../../packages/mcp-rks/src/shared/guard-approval-verify.mjs");
    expect(v.loadTrustAnchorKeys).not.toHaveBeenCalled();
    expect(v.verifyApprovalSignature).not.toHaveBeenCalled();
  });
});
