/**
 * backlog.fix.lease-pending-stash-mirror-contention — setPendingStash / clearPendingStash check
 * markLeasePendingStash's result, retry once on contention, record a degraded indicator
 * (session.leaseMirror) and return the observed mirror outcome.
 *
 * Unit tier, in-process: a fresh module instance (vi.resetModules plus re-import) against the same
 * mkdtemp project root stands in for a second mcp-rks process. markLeasePendingStash is wrapped via
 * vi.doMock so a test can force a contended or throwing mirror write; otherwise the wrapper
 * delegates to the real disk-store write. No subprocess is spawned.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const h = vi.hoisted(() => ({
  loadRoot: { value: null },
  markImpl: { value: null },
}));

vi.mock("../../packages/mcp-rks/src/server/guardrails-audit.mjs", async (io) => ({
  ...(await io()),
  guardrailsOff: async () => ({ ok: true }),
  guardrailsOn: async () => ({ ok: true }),
  guardrailsAbort: async () => ({ ok: true }),
}));
vi.mock("../../packages/mcp-rks/src/server/project.mjs", async (io) => ({
  ...(await io()),
  loadContext: async (projectId) => ({ record: { id: projectId, root: h.loadRoot.value }, projectJson: {} }),
}));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INIT_PATH = path.join(ROOT, "packages/mcp-rks/src/tools/governor-init.mjs");
const TOKEN_PATH = path.join(ROOT, "packages/mcp-rks/src/shared/governor-token.mjs");
const LEASE_PATH = path.join(ROOT, "packages/mcp-rks/src/shared/project-lease.mjs");

const OPS = { projectId: "p", flowType: "ops" };
const QA = { projectId: "p", flowType: "qa", problemId: "backlog.feat.lease-qa" };

let dir, tok, init, markCalls;

// Fresh module instances against the same project root simulate a second mcp-rks process.
async function boot() {
  vi.resetModules();
  vi.doMock(LEASE_PATH, async (io) => {
    const real = await io();
    return {
      ...real,
      markLeasePendingStash: (args) => {
        markCalls.push(args);
        const impl = h.markImpl.value;
        return impl ? impl(args, real.markLeasePendingStash) : real.markLeasePendingStash(args);
      },
    };
  });
  tok = await import(TOKEN_PATH);
  init = await import(INIT_PATH);
  tok.setProjectRoot(dir);
}

const leaseRecords = () => {
  const d = path.join(dir, ".rks", "session", "lease");
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d)
    .filter((n) => n.endsWith(".json") && !n.startsWith("."))
    .map((n) => JSON.parse(fs.readFileSync(path.join(d, n), "utf8")));
};
const persistedFlag = (token) => {
  const rec = leaseRecords().find((r) => r.sessions && Object.prototype.hasOwnProperty.call(r.sessions, token));
  return rec ? rec.sessions[token].pendingStash : undefined;
};
// Contend the first n mirror calls, then delegate to the real disk-store write.
const contendFirst = (n) => {
  let left = n;
  return (args, real) => {
    if (left > 0) {
      left -= 1;
      return { marked: false, contended: true, holderKey: "contended-holder" };
    }
    return real(args);
  };
};
const errorLinesFor = (spy, token) => spy.mock.calls
  .map((c) => c.map(String).join(" "))
  .filter((line) => line.includes(token.slice(0, 8)));

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-stash-mirror-"));
  h.loadRoot.value = dir;
  h.markImpl.value = null;
  markCalls = [];
  delete process.env.RKS_DISPATCH_RUN_ID;
  delete process.env.RKS_ACTOR;
  delete process.env.RKS_VIA;
  delete process.env.RKS_VIA_DEFAULT;
  await boot();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock(LEASE_PATH);
  try { tok.resetToken(); } catch { /* ignore */ }
  try { tok.setProjectRoot(null); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("setPendingStash lease mirror", () => {
  it("a contended first write is retried once and the persisted holder record carries pendingStash true", () => {
    const holder = init.handleGovernorInit(OPS);
    expect(holder.ok).toBe(true);
    h.markImpl.value = contendFirst(1);
    const out = tok.setPendingStash(holder.token, async () => {});
    expect(out).toMatchObject({ marked: true, retried: true });
    expect(markCalls).toHaveLength(2);
    expect(markCalls.every((a) => a.token === holder.token && a.pendingStash === true)).toBe(true);
    expect(persistedFlag(holder.token)).toBe(true);
    expect(tok.getSession(holder.token).leaseMirror ?? null).toBeNull();
  });

  it("a doubly contended write keeps the in-memory flag, records a degraded indicator, logs once and returns the observed outcome", () => {
    const holder = init.handleGovernorInit(OPS);
    expect(holder.ok).toBe(true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.markImpl.value = contendFirst(2);
    const out = tok.setPendingStash(holder.token, async () => {});
    expect(out).toMatchObject({ marked: false, contended: true, retried: true });
    expect(markCalls).toHaveLength(2);
    const session = tok.getSession(holder.token);
    expect(session.pendingStash).toBe(true);
    expect(session.leaseMirror).toMatchObject({ pendingStash: true, marked: false, contended: true });
    const lines = errorLinesFor(errSpy, holder.token);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("contended");
    expect(persistedFlag(holder.token)).not.toBe(true);
  });

  it("a thrown mirror error is caught, recorded in the degraded indicator and does not propagate", () => {
    const holder = init.handleGovernorInit(OPS);
    expect(holder.ok).toBe(true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.markImpl.value = () => { throw new Error("mirror boom"); };
    let out;
    expect(() => { out = tok.setPendingStash(holder.token, async () => {}); }).not.toThrow();
    expect(out).toMatchObject({ marked: false });
    const session = tok.getSession(holder.token);
    expect(session.pendingStash).toBe(true);
    expect(session.leaseMirror).toMatchObject({ pendingStash: true, marked: false });
    expect(String(session.leaseMirror.error)).toContain("mirror boom");
    const lines = errorLinesFor(errSpy, holder.token);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("mirror boom");
  });

  it("a no-holder result records no degraded indicator and logs nothing", () => {
    const holder = init.handleGovernorInit(OPS);
    expect(holder.ok).toBe(true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.markImpl.value = () => ({ marked: false, holderKey: null });
    const out = tok.setPendingStash(holder.token, async () => {});
    expect(out).toMatchObject({ marked: false });
    expect(out.contended).not.toBe(true);
    expect(markCalls).toHaveLength(1);
    expect(tok.getSession(holder.token).pendingStash).toBe(true);
    expect(tok.getSession(holder.token).leaseMirror ?? null).toBeNull();
    expect(errorLinesFor(errSpy, holder.token)).toHaveLength(0);
  });
});

describe("clearPendingStash lease mirror", () => {
  it("a contended first clear is retried once and the persisted holder record carries pendingStash false", () => {
    const holder = init.handleGovernorInit(OPS);
    expect(holder.ok).toBe(true);
    expect(tok.setPendingStash(holder.token, async () => {})).toMatchObject({ marked: true });
    expect(persistedFlag(holder.token)).toBe(true);
    markCalls.length = 0;
    h.markImpl.value = contendFirst(1);
    const out = tok.clearPendingStash(holder.token);
    expect(out).toMatchObject({ marked: true, retried: true });
    expect(markCalls).toHaveLength(2);
    expect(markCalls.every((a) => a.token === holder.token && a.pendingStash === false)).toBe(true);
    expect(persistedFlag(holder.token)).toBe(false);
    expect(tok.getSession(holder.token).leaseMirror ?? null).toBeNull();
  });

  it("a doubly contended clear is reported, not left as an unreported stale true", () => {
    const holder = init.handleGovernorInit(OPS);
    expect(holder.ok).toBe(true);
    expect(tok.setPendingStash(holder.token, async () => {})).toMatchObject({ marked: true });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    markCalls.length = 0;
    h.markImpl.value = contendFirst(2);
    const out = tok.clearPendingStash(holder.token);
    expect(out).toMatchObject({ marked: false, contended: true, retried: true });
    expect(markCalls).toHaveLength(2);
    const session = tok.getSession(holder.token);
    expect(session.pendingStash).toBe(false);
    expect(session.leaseMirror).toMatchObject({ pendingStash: false, marked: false, contended: true });
    const lines = errorLinesFor(errSpy, holder.token);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("contended");
    expect(persistedFlag(holder.token)).toBe(true);
  });
});

describe("pendingStash lease mirror: cross-process persistence", () => {
  it("a fresh module instance reads the mirrored flag from the disk record and its project_leased refusal reports it, true then false", async () => {
    const holder = init.handleGovernorInit(OPS);
    expect(holder.ok).toBe(true);
    const tokA = tok;
    expect(tokA.setPendingStash(holder.token, async () => {})).toMatchObject({ marked: true });

    await boot(); // instance B: fresh modules, same project root
    expect(persistedFlag(holder.token)).toBe(true);
    const blocked = init.handleGovernorInit(QA);
    expect(blocked.reason).toBe("project_leased");
    expect(blocked.holder.pendingStash).toBe(true);

    expect(tokA.clearPendingStash(holder.token)).toMatchObject({ marked: true });
    expect(persistedFlag(holder.token)).toBe(false);
    const cleared = init.handleGovernorInit(QA);
    expect(cleared.reason).toBe("project_leased");
    expect(cleared.holder.pendingStash).toBe(false);
  });
});
