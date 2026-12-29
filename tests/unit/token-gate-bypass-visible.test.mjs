/**
 * backlog.feat.token-gate-bypass-visible: unit witness for the token-gate bypass report.
 * The spawn cases follow tests/unit/mcp-boot-dotenv-bypass-vars.test.mjs: a temp project root with
 * an empty .routekit/hooks/, a temp HOME, scrubbed bypass/credential env and an explicit spawnSync
 * timeout.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import {
  tokenGateBypass,
  tokenGateAuditFields,
  reportTokenGateBypass,
  TOKEN_GATE_BYPASS_EVENT,
} from "../../packages/mcp-rks/src/shared/token-gate-bypass.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// backlog.fix.token-gate-test-mode-env-bypass-removed: the boot cases spawn the server entry directly
// (src/server.mjs runs startServer() when run as a script), which loads no .env file. This replaces the
// bin path, which no case uses any more.
const SERVER_ENTRY = path.join(repoRoot, "packages", "mcp-rks", "src", "server.mjs");
const serverSrc = () => fs.readFileSync(path.join(repoRoot, "packages", "mcp-rks", "src", "server.mjs"), "utf8");
const BYPASS = ["RKS_SKIP_PREFLIGHT", "RKS_TEST_MODE", "NODE_ENV"];
const SCRUBBED = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ROUTEKIT_LLM_PROVIDER", "RKS_PROJECT_ROOT", "ROUTEKIT_PROJECT_ID"];
const SPAWN_TIMEOUT_MS = 15_000;
const SECRET = "sk-ant-token-gate-sentinel-not-a-real-key";

// Every combination of the three bypass variables, set or unset.
const COMBOS = [0, 1, 2, 3, 4, 5, 6, 7].map((bits) => ({
  ...(bits & 1 ? { RKS_SKIP_PREFLIGHT: "1" } : {}),
  ...(bits & 2 ? { NODE_ENV: "test" } : {}),
  ...(bits & 4 ? { RKS_TEST_MODE: "1" } : {}),
}));

// backlog.fix.token-gate-test-mode-env-bypass-removed: NODE_ENV=test and RKS_TEST_MODE=1 no longer bypass the
// gate either, so no combination of the three variables switches it off.
const HOOKS_FATAL = "FATAL: .routekit/hooks/ directory missing!";
const NODE_ENV_TEST = Object.freeze({ NODE_ENV: "test" });
const TEST_MODE_ON = Object.freeze({ RKS_TEST_MODE: "1" });
const ALL_THREE = Object.freeze({ RKS_SKIP_PREFLIGHT: "1", NODE_ENV: "test", RKS_TEST_MODE: "1" });
const NO_BYPASS = Object.freeze({ vars: [], active: false });

// backlog.fix.src-test-env-read-allowlist-scan: every file, of any extension, so a read in a .js or .cjs
// file under src is scanned too.
function listFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

describe("tokenGateBypass (AC1)", () => {
  it("returns inactive with no vars for an empty env", () => {
    expect(tokenGateBypass({})).toEqual({ active: false, vars: [] });
  });

  it("names no bypass value for NODE_ENV=test, RKS_TEST_MODE=1 or RKS_SKIP_PREFLIGHT=1", () => {
    // backlog.fix.token-gate-test-mode-env-bypass-removed: the bypass list is empty.
    expect(tokenGateBypass(NODE_ENV_TEST)).toEqual(NO_BYPASS);
    expect(tokenGateBypass(TEST_MODE_ON)).toEqual(NO_BYPASS);
    expect(tokenGateBypass(ALL_THREE)).toEqual(NO_BYPASS);
  });

  it("ignores values other than the exact bypass values", () => {
    expect(tokenGateBypass({ RKS_SKIP_PREFLIGHT: "0", NODE_ENV: "production", RKS_TEST_MODE: "true" })).toEqual({ active: false, vars: [] });
  });
});

describe("gate decision unchanged (AC2)", () => {
  it("active is false for all eight combinations of the three variables", () => {
    // backlog.fix.token-gate-test-mode-env-bypass-removed: NODE_ENV=test and RKS_TEST_MODE=1 no longer switch off the gate.
    const actual = COMBOS.map((env) => tokenGateBypass(env).active);
    expect(actual).toHaveLength(8);
    expect(actual).toEqual([false, false, false, false, false, false, false, false]);
  });

  it("server.mjs derives _skipTokenValidation from tokenGateBypass and keeps the protected-tool gate line", () => {
    const src = serverSrc();
    expect(src).toMatch(/const _skipTokenValidation = tokenGateBypass\([^)]*\)\.active/);
    // backlog.feat.admission-decision-table-decide: the protected-tool gate is the session-stage decide()
    // call, which receives the gate as tokenGateArmed (the negation of _skipTokenValidation).
    expect(src).toContain("tokenGateArmed: !_skipTokenValidation, leaseRefused: Boolean(_leaseRefusal) },");
  });
});

describe("boot report (AC3, AC6)", () => {
  it("produces neither event nor stderr line for NODE_ENV=test and RKS_TEST_MODE=1", () => {
    // backlog.fix.token-gate-test-mode-env-bypass-removed: neither value disables the gate, so there is nothing to report.
    const emit = vi.fn();
    const write = vi.fn();
    const result = reportTokenGateBypass({ env: { ...NODE_ENV_TEST, ...TEST_MODE_ON }, emit, write });
    expect(TOKEN_GATE_BYPASS_EVENT).toBe("governance.token_gate_bypass");
    expect(result).toEqual({ reported: false, vars: [] });
    expect(emit).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("produces neither event nor stderr line when no bypass variable is set", () => {
    const emit = vi.fn();
    const write = vi.fn();
    reportTokenGateBypass({ env: { NODE_ENV: "production" }, emit, write });
    expect(emit).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("never carries other environment content or a secret value", () => {
    const emit = vi.fn();
    const write = vi.fn();
    const env = { RKS_TEST_MODE: "1", ANTHROPIC_API_KEY: SECRET, HOME: "/tmp/token-gate-home-sentinel" };
    reportTokenGateBypass({ env, emit, write });
    const out = JSON.stringify(emit.mock.calls) + write.mock.calls.map((c) => c[0]).join("") + JSON.stringify(tokenGateAuditFields(env));
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("ANTHROPIC_API_KEY");
    expect(out).not.toContain("token-gate-home-sentinel");
    // backlog.fix.token-gate-test-mode-env-bypass-removed: RKS_TEST_MODE=1 is no longer a bypass value, so nothing
    // is emitted, written or added to the audit fields.
    expect(emit).not.toHaveBeenCalled();
    expect(out).toBe("[]{}");
  });

  it("startServer wires the boot report", () => {
    const src = serverSrc();
    expect(src).toContain("reportTokenGateBypass(");
    // backlog.feat.remote-http-entry-multi-session: the call sits inside bootServer's body (the boot
    // path), and startServer runs bootServer() before connectServer(), whose body holds the only
    // transport connect.
    const boot = src.indexOf("export function bootServer() {");
    expect(boot, "bootServer declaration").toBeGreaterThan(-1);
    const connectDecl = src.indexOf("export async function connectServer(transport) {");
    expect(connectDecl, "connectServer declaration").toBeGreaterThan(boot);
    const bootBody = src.slice(boot, connectDecl);
    expect(bootBody.indexOf("reportTokenGateBypass("), "reportTokenGateBypass( inside bootServer").toBeGreaterThan(-1);
    expect(bootBody, "no transport connect inside bootServer").not.toContain("server.connect(");

    const start = src.indexOf("export async function startServer(transport) {");
    expect(start, "startServer declaration").toBeGreaterThan(-1);
    const startBody = src.slice(start, src.indexOf("\n}\n", start));
    const bootCall = startBody.indexOf("bootServer();");
    const connectCall = startBody.indexOf("connectServer(");
    expect(bootCall, "bootServer() inside startServer").toBeGreaterThan(-1);
    expect(connectCall, "connectServer( inside startServer").toBeGreaterThan(-1);
    expect(bootCall, "boot path precedes transport connect").toBeLessThan(connectCall);
    expect(startBody, "startServer connects only through connectServer").not.toContain("server.connect(");

    const connectBody = src.slice(connectDecl, src.indexOf("\n}\n", connectDecl));
    expect(connectBody).toContain("await server.connect(");
  });
});

describe("audit fields (AC4)", () => {
  it("adds no key with NODE_ENV=test, with RKS_TEST_MODE=1, or with all three set", () => {
    // backlog.fix.token-gate-test-mode-env-bypass-removed: no mcp.tool audit event carries tokenGate: "bypassed".
    expect(tokenGateAuditFields(NODE_ENV_TEST)).toEqual({});
    expect(tokenGateAuditFields(TEST_MODE_ON)).toEqual({});
    expect(tokenGateAuditFields(ALL_THREE)).toEqual({});
  });

  it("adds no key when the gate is enforced", () => {
    expect(tokenGateAuditFields({})).toEqual({});
    expect(Object.keys(tokenGateAuditFields({ NODE_ENV: "production" }))).toEqual([]);
  });

  it("server.mjs spreads the audit fields onto the mcp.tool audit event", () => {
    const src = serverSrc();
    expect(src).toContain("tokenGateAuditFields(");
    // The spread sits inside the payload of the one emit that names mcp.tool.complete / mcp.tool.failed.
    const anchor = src.indexOf('_auditOk ? "mcp.tool.complete" : "mcp.tool.failed"');
    expect(anchor, "mcp.tool audit emit anchor").toBeGreaterThan(-1);
    const payloadEnd = src.indexOf("\n      );", anchor);
    expect(payloadEnd, "end of the mcp.tool audit emit call").toBeGreaterThan(anchor);
    expect(src.slice(anchor, payloadEnd)).toMatch(/\.\.\.tokenGateAuditFields\(/);
  });
});

describe("boot stderr and the boot hooks check from the server entry (AC3)", () => {
  let tmp;
  let home;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "token-gate-bypass-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "token-gate-bypass-home-"));
    fs.mkdirSync(path.join(tmp, ".routekit", "hooks"), { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // backlog.fix.token-gate-test-mode-env-bypass-removed: the bypass and credential keys are removed from the
  // process.env spread, then HOME, USERPROFILE and XDG_CONFIG_HOME are assigned under os.tmpdir().
  function bootRun(extraEnv = {}) {
    const env = { ...process.env };
    for (const k of [...BYPASS, ...SCRUBBED]) delete env[k];
    Object.assign(env, {
      ROUTEKIT_PROJECT_ROOT: tmp,
      CLAUDE_PROJECT_DIR: tmp,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub",
      ...extraEnv,
    });
    const res = spawnSync(process.execPath, [SERVER_ENTRY], { env, cwd: tmp, encoding: "utf8", input: "", timeout: SPAWN_TIMEOUT_MS });
    const stderr = res.stderr || "";
    return {
      status: res.status,
      signal: res.signal,
      gateLines: stderr.split("\n").filter((l) => l.includes("token gate disabled")),
      fatal: stderr.includes(HOOKS_FATAL),
    };
  }

  it("writes no token-gate line and passes the hooks check when RKS_TEST_MODE=1 or NODE_ENV=test is in the process env", () => {
    const rows = [{ RKS_TEST_MODE: "1" }, { NODE_ENV: "test" }].map((extra) => {
      const r = bootRun(extra);
      return [JSON.stringify(extra), r.gateLines, r.fatal];
    });
    expect(rows).toEqual([
      ['{"RKS_TEST_MODE":"1"}', [], false],
      ['{"NODE_ENV":"test"}', [], false],
    ]);
  }, 2 * SPAWN_TIMEOUT_MS + 5_000);

  it("writes no token-gate line when no bypass variable is set", () => {
    expect(bootRun().gateLines).toEqual([]);
  }, SPAWN_TIMEOUT_MS + 5_000);

  it("runs the boot hooks check with RKS_TEST_MODE=1 or NODE_ENV=test set: a root without .routekit/hooks exits 1 with the FATAL line, as with neither set", () => {
    fs.rmSync(path.join(tmp, ".routekit"), { recursive: true, force: true });
    expect(fs.existsSync(path.join(tmp, ".routekit", "hooks"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "templates", "generic", ".routekit", "hooks"))).toBe(false);
    const rows = [{}, { RKS_TEST_MODE: "1" }, { NODE_ENV: "test" }].map((extra) => {
      const r = bootRun(extra);
      return [JSON.stringify(extra), r.signal, r.status, r.fatal];
    });
    // The first row (neither value set) is the positive control: the check is observed firing.
    expect(rows).toEqual([
      ["{}", null, 1, true],
      ['{"RKS_TEST_MODE":"1"}', null, 1, true],
      ['{"NODE_ENV":"test"}', null, 1, true],
    ]);
  }, 3 * SPAWN_TIMEOUT_MS + 5_000);
});

describe("no NODE_ENV or RKS_TEST_MODE switch under packages/mcp-rks/src (AC6)", () => {
  // backlog.fix.src-test-env-read-allowlist-scan: every line under packages/mcp-rks/src that names NODE_ENV or
  // RKS_TEST_MODE must be a // comment line or one of the observation-only uses below, each pinned to the block
  // it sits in. Any other read, under any variable name, fails this test.
  const TEST_ENV_NAMES = Object.freeze(["NODE_ENV", "RKS_TEST_MODE"]);
  const OBSERVATION_ONLY = Object.freeze([
    { file: "packages/mcp-rks/src/project-context.mjs", text: "RKS_TEST_MODE: process.env.RKS_TEST_MODE,", within: "const savedBypassVars = {" },
    { file: "packages/mcp-rks/src/project-context.mjs", text: "NODE_ENV: process.env.NODE_ENV,", within: "const savedBypassVars = {" },
    {
      file: "packages/mcp-rks/src/server.mjs",
      text: 'isTestMode: process.env.NODE_ENV === "test" || process.env.RKS_TEST_MODE === "1",',
      within: 'getTelemetryCollector().emit("mcp.server.start", rksRoot, {',
    },
  ]);
  const srcFiles = () => listFiles(path.join(repoRoot, "packages", "mcp-rks", "src")).map((f) => path.relative(repoRoot, f).split(path.sep).join("/"));
  const hitsFor = (files, names) => {
    const hits = [];
    for (const rel of files) {
      const lines = fs.readFileSync(path.join(repoRoot, rel), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (names.some((name) => line.includes(name))) hits.push({ file: rel, line: i + 1, text: line.trim(), lines });
      });
    }
    return hits;
  };
  // The entry a hit matches, or null: the exact trimmed text in the entry's file, where walking up, the first
  // line that opens a block is the entry's within line and no closing line comes before it.
  const observationEntry = (hit) => {
    for (const entry of OBSERVATION_ONLY) {
      if (entry.file !== hit.file || entry.text !== hit.text) continue;
      for (let j = hit.line - 2; j >= 0; j--) {
        const above = hit.lines[j].trim();
        if (above === entry.within) return entry;
        if (above.startsWith("}") || above.endsWith("{")) break;
      }
    }
    return null;
  };
  const isComment = (hit) => hit.text.startsWith("//");
  const unlisted = (hits) => hits.filter((h) => !isComment(h) && observationEntry(h) === null).map((h) => `${h.file}:${h.line}: ${h.text}`);

  it("every NODE_ENV or RKS_TEST_MODE line under packages/mcp-rks/src is a // comment or a listed observation-only use", () => {
    const files = srcFiles();
    // Positive control: the walk reached the files that hold the checks and the observation-only uses.
    expect(files).toEqual(expect.arrayContaining([
      "packages/mcp-rks/src/server.mjs",
      "packages/mcp-rks/src/shared/token-gate-bypass.mjs",
      "packages/mcp-rks/src/project-context.mjs",
    ]));
    expect(unlisted(hitsFor(files, TEST_ENV_NAMES))).toEqual([]);
  });

  it("each observation-only entry matches exactly one line, so the list holds no stale or duplicated entry", () => {
    const hits = hitsFor(srcFiles(), TEST_ENV_NAMES);
    expect(OBSERVATION_ONLY.map((entry) => hits.filter((h) => observationEntry(h) === entry).length)).toEqual([1, 1, 1]);
  });

  it("the classifier flags a read under another name, an inline read, a trailing-comment line, and a listed text outside its block or file", () => {
    const fake = (file, lines, index) => ({ file, line: index + 1, text: lines[index].trim(), lines });
    const serverFile = "packages/mcp-rks/src/server.mjs";
    const listedLine = '    isTestMode: process.env.NODE_ENV === "test" || process.env.RKS_TEST_MODE === "1",';
    const emitLine = '  getTelemetryCollector().emit("mcp.server.start", rksRoot, {';
    const flagged = unlisted([
      fake(serverFile, ['const underTest = process.env.RKS_TEST_MODE === "1";', "if (!underTest) {"], 0),
      fake(serverFile, ['if (process.env.NODE_ENV !== "test" && !verifyHooksPresent(rksRoot)) {'], 0),
      fake(serverFile, ['const skip = process.env.NODE_ENV === "test"; // observation only'], 0),
      fake(serverFile, ["function f() {", "}", listedLine], 2),
      fake(serverFile, [emitLine, "    extra: {", listedLine], 2),
      fake("packages/mcp-rks/src/other.mjs", [emitLine, listedLine], 1),
    ]);
    expect(flagged).toHaveLength(6);
    // Positive control: the listed use in its own block and a // comment line are not flagged.
    expect(unlisted([fake(serverFile, [emitLine, listedLine], 1), fake(serverFile, ["  // NODE_ENV is not read here"], 0)])).toEqual([]);
  });

  it("no isTestMode identifier survives outside the mcp.server.start payload key, and the old gate patterns stay absent", () => {
    const hits = hitsFor(srcFiles(), ["isTestMode"]);
    expect(unlisted(hits)).toEqual([]);
    expect(hits.filter((h) => observationEntry(h) !== null).map((h) => h.file)).toEqual(["packages/mcp-rks/src/server.mjs"]);
    expect(hits.filter((h) => /!isTestMode|isTestMode\s*(&&|\|\||\?)/.test(h.text)).map((h) => `${h.file}:${h.line}`)).toEqual([]);
    expect(serverSrc()).not.toMatch(/\b(const|let|var)\s+isTestMode\b/);
  });

  it("the token check and the boot hooks check stay unconditional", () => {
    const src = serverSrc();
    expect(src).toContain("if (!verifyHooksPresent(rksRoot)) {");
    expect(src).toMatch(/const _skipTokenValidation = tokenGateBypass\(process\.env\)\.active;/);
    expect(COMBOS.every((e) => !tokenGateBypass(e).active)).toBe(true);
  });
});
