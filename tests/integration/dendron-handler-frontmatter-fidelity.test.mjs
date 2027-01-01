/**
 * backlog.fix.dendron-update-field-rewrites-untouched-frontmatter (ARCH round-2 amendment)
 *
 * dendron_edit_note, dendron_mark_implemented and rks_arch_verdict build and write
 * frontmatter inline in server.mjs instead of calling the dendron.mjs library writers.
 * Each is driven here through the REAL server (createServer over InMemoryTransport,
 * skipCommit: true) against a temp project root, and the note is re-read from disk.
 * Evidence is taken from disk, never from the response envelope.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeTempDir, writeFile } from "../helpers/tmp.mjs";
import { parseFrontmatter } from "../../packages/mcp-rks/src/dendron.mjs";

const STORY = "backlog.fix.probe";
const ORIGINAL_LINES = [
  "id: backlog.fix.probe",
  "title: Probe story",
  "status: draft",
  "retrieved: 2026-09-29",
  'quoted: "already quoted"',
  "created: 1790709875399",
  "updated: 1790709893251",
  "phase: draft",
  "targetFiles:",
  '  - path: "src/probe.mjs"',
  '    op: "edit"',
];
const BODY = "\n## Problem\n\nBody text.\n\n## Solution\n\nSecond paragraph.\n";
const RAW = `---\n${ORIGINAL_LINES.join("\n")}\n---\n${BODY}`;

function frontmatterLines(raw) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) throw new Error("no frontmatter block on disk");
  return m[1].split("\n");
}

function afterFence(raw) {
  const m = raw.match(/^---\n[\s\S]*?\n---/);
  if (!m) throw new Error("no frontmatter block");
  return raw.slice(m[0].length);
}

function expectLinesInOrder(after, expected) {
  const lines = frontmatterLines(after);
  let cursor = -1;
  for (const line of expected) {
    const at = lines.indexOf(line);
    expect(at, `untouched line lost or rewritten: ${line}`).toBeGreaterThan(-1);
    expect(at, `untouched line reordered: ${line}`).toBeGreaterThan(cursor);
    cursor = at;
  }
}

const except = (...keys) => ORIGINAL_LINES.filter((l) => !keys.some((k) => l.startsWith(`${k}:`)));

// backlog.fix.test-suite-takes-real-governor-tokens: every CallTool call carries a real open-flow session
// issued in this process by createSession and runs with the token gate armed (NODE_ENV=production,
// RKS_TEST_MODE and RKS_SKIP_PREFLIGHT cleared) under a temp HOME (HOME, USERPROFILE, XDG_CONFIG_HOME);
// the env is restored and the session ended after it.
const ARMED_GATE_KEYS = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_REGISTRY_PATH"];
async function withArmedGate(fn) {
  const prev = Object.fromEntries(ARMED_GATE_KEYS.map((k) => [k, process.env[k]]));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-fm-fidelity-gate-home-"));
  process.env.NODE_ENV = "production";
  delete process.env.RKS_TEST_MODE;
  delete process.env.RKS_SKIP_PREFLIGHT;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  // A temp project registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl.
  process.env.RKS_REGISTRY_PATH = path.join(home, "registry.jsonl");
  try {
    return await fn();
  } finally {
    for (const k of ARMED_GATE_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function callTool(name, args) {
  const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
  const { createSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const { token } = createSession({ projectId: "lane-fixture", flowType: "open" });
  try {
    const r = await withArmedGate(() =>
      client.callTool({ name, arguments: { skipCommit: true, ...args, _governorToken: token } }),
    );
    return JSON.parse(r?.content?.[0]?.text ?? "{}");
  } finally {
    endSession(token);
    await client.close();
  }
}

// AC5 (backlog.fix.test-suite-takes-real-governor-tokens): no chain state admits dendron_mark_implemented,
// so its handler is called outside CallTool: the function registerDendronHandlers registers, with
// TOOL_ARG_SCHEMAS.dendron_mark_implemented and the DENDRON_HANDLER_HELPERS object createServer itself passes.
async function callMarkImplemented(args) {
  const { DENDRON_HANDLER_HELPERS, TOOL_ARG_SCHEMAS } = await import("../../packages/mcp-rks/src/server.mjs");
  const { registerDendronHandlers } = await import("../../packages/mcp-rks/src/server/handlers/dendron.mjs");
  const handlers = new Map();
  registerDendronHandlers(
    { registerHandler: (tool, handler) => handlers.set(tool, handler) },
    { markImplementedSchema: TOOL_ARG_SCHEMAS.dendron_mark_implemented },
    DENDRON_HANDLER_HELPERS,
  );
  const r = await handlers.get("dendron_mark_implemented")({ skipCommit: true, ...args }, {});
  return JSON.parse(r?.content?.[0]?.text ?? "{}");
}

describe("MCP frontmatter writers leave untouched frontmatter byte-identical", () => {
  const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
  let savedTz;
  let root;
  let notePath;

  beforeEach(() => {
    savedTz = process.env.TZ;
    process.env.TZ = "America/Denver";
    root = makeTempDir("dendron_handler_fm_fidelity");
    fs.mkdirSync(path.join(root, "notes"), { recursive: true });
    // A real project root (no lanes key); a non-project root is read-only
    // (backlog.feat.mcp-boot-root-validity.non-project-root-fails-closed).
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "lane-fixture" }));
    process.env.ROUTEKIT_PROJECT_ROOT = root;
    notePath = path.join(root, "notes", `${STORY}.md`);
    writeFile(notePath, RAW);
  });

  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
    if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
    else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("positive control: the pinned zone is west of UTC, so Date.toString() shifts the day", () => {
    expect(String(new Date("2026-09-29"))).toContain("Sep 28 2026");
  });

  it("dendron_edit_note keeps every frontmatter line except updated: byte-identical and emits today's body form", async () => {
    const res = await callTool("dendron_edit_note", {
      filename: STORY,
      patches: [{ search: "Body text.", replace: "Patched text." }],
    });
    expect(res.ok).toBe(true);
    const after = fs.readFileSync(notePath, "utf8");
    expectLinesInOrder(after, except("updated"));
    expect(frontmatterLines(after)).toContain("retrieved: 2026-09-29");
    expect(frontmatterLines(after)).toContain("title: Probe story");
    expect(frontmatterLines(after)).toContain('quoted: "already quoted"');
    expect(after).not.toMatch(/GMT/);
    // today's emitted body form: closing fence, one blank line, patched body with leading whitespace stripped
    expect(afterFence(after)).toBe("\n\n## Problem\n\nPatched text.\n\n## Solution\n\nSecond paragraph.\n");
    const data = parseFrontmatter(after).data;
    expect(typeof data.updated).toBe("number");
    expect(data.updated).not.toBe(1790709893251);
  });

  it("dendron_edit_note on a note with no id key adds an id: line and keeps every other line byte-identical", async () => {
    const noIdLines = except("id");
    writeFile(notePath, `---\n${noIdLines.join("\n")}\n---\n${BODY}`);
    const res = await callTool("dendron_edit_note", {
      filename: STORY,
      patches: [{ search: "Body text.", replace: "Patched text." }],
    });
    expect(res.ok).toBe(true);
    const after = fs.readFileSync(notePath, "utf8");
    expect(frontmatterLines(after).some((l) => l.startsWith("id:"))).toBe(true);
    expect(parseFrontmatter(after).data.id).toBe(STORY);
    expectLinesInOrder(after, noIdLines.filter((l) => !l.startsWith("updated:")));
  });

  it("dendron_mark_implemented moves the note, changes only id/status/updated/commitId, and carries the body byte-for-byte", async () => {
    const res = await callMarkImplemented({ filename: STORY, commitId: "abc1234" });
    expect(res.ok).toBe(true);
    expect(fs.existsSync(notePath)).toBe(false);
    const movedPath = path.join(root, "notes", "backlog.z_implemented.fix.probe.md");
    expect(fs.existsSync(movedPath)).toBe(true);
    const after = fs.readFileSync(movedPath, "utf8");
    expectLinesInOrder(after, except("id", "status", "updated", "commitId"));
    expect(frontmatterLines(after)).toContain("retrieved: 2026-09-29");
    expect(after).not.toMatch(/GMT/);
    const data = parseFrontmatter(after).data;
    expect(data.id).toBe("backlog.z_implemented.fix.probe");
    expect(data.status).toBe("implemented");
    expect(data.commitId).toBe("abc1234");
    expect(afterFence(after)).toBe(afterFence(RAW));
  });

  it("an armed, tokened CallTool call of dendron_mark_implemented is refused chain_violation and leaves the note in place", async () => {
    const res = await callTool("dendron_mark_implemented", { filename: STORY, commitId: "abc1234" });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("chain_violation");
    expect(fs.existsSync(path.join(root, "notes", "backlog.z_implemented.fix.probe.md"))).toBe(false);
    expect(fs.readFileSync(notePath, "utf8")).toBe(RAW);
  });

  it("rks_arch_verdict (approved) changes only updated:, the arch_* lines and phase:, and leaves the body byte-identical", async () => {
    // backlog.fix.arch-verdict-refuses-qa-incomplete-story: approved is refused on a draft story, so this
    // case starts from the fixture at phase ready; every other line is the original.
    const savedHomeEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rks-fm-fidelity-home-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    try {
      const readyRaw = RAW.replace("\nphase: draft\n", "\nphase: ready\n");
      expect(readyRaw).not.toBe(RAW);
      writeFile(notePath, readyRaw);
      const res = await callTool("rks_arch_verdict", { projectId: "p", storyId: STORY, findings: [] });
      expect(res.ok).toBe(true);
      expect(res.verdict).toBe("approved");
      const after = fs.readFileSync(notePath, "utf8");
      expectLinesInOrder(after, except("updated", "phase"));
      expect(frontmatterLines(after)).toContain("retrieved: 2026-09-29");
      expect(frontmatterLines(after)).toContain("title: Probe story");
      expect(after).not.toMatch(/GMT/);
      // the written arch_* lines keep their current emitted form
      expect(frontmatterLines(after)).toContain('arch_verdict: "approved"');
      expect(parseFrontmatter(after).data.phase).toBe("arch-approved");
      expect(afterFence(after)).toBe(afterFence(RAW));
    } finally {
      for (const [k, v] of Object.entries(savedHomeEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("rks_arch_verdict (needs-revision) leaves phase: and every other non-arch line byte-identical", async () => {
    const res = await callTool("rks_arch_verdict", {
      projectId: "p",
      storyId: STORY,
      findings: [{ item: 1, file: "a.mjs", detail: "d" }],
    });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("needs-revision");
    const after = fs.readFileSync(notePath, "utf8");
    expectLinesInOrder(after, except("updated"));
    expect(frontmatterLines(after)).toContain("phase: draft");
    expect(after).not.toMatch(/GMT/);
    expect(afterFence(after)).toBe(afterFence(RAW));
  });
});
