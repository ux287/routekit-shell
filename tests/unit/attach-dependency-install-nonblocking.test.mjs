import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  runDependencyInstall,
  runDependencyInstallAsync,
} from "../../packages/cli/src/project/bootstrap.mjs";

// backlog.fix.attach-dependency-install-nonblocking
// Every install here goes through an injected fake spawn: no real npm, no subprocess.

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.resume = vi.fn();
  child.stderr.resume = vi.fn();
  child.stdout.destroy = vi.fn();
  child.stderr.destroy = vi.fn();
  child.kill = vi.fn(() => {
    setImmediate(() => {
      child.emit("exit", null, "SIGTERM");
      child.emit("close", null, "SIGTERM");
    });
    return true;
  });
  return child;
}

function exitLater(child, code) {
  setImmediate(() => {
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

describe("runDependencyInstallAsync", () => {
  let tmp;
  let warnSpy;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rks-install-async-"));
    fs.writeFileSync(path.join(tmp, "package.json"), "{}");
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("resolves { ran: false } without spawning when no install command is resolved", async () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "rks-install-async-bare-"));
    const spawnSpy = vi.fn();
    try {
      const res = await runDependencyInstallAsync(bare, { spawn: spawnSpy });
      expect(res).toEqual({ ran: false });
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  it("resolves { ran: true, ok: true } on exit 0 after spawning npm install in projectRoot", async () => {
    const spawnSpy = vi.fn(() => exitLater(fakeChild(), 0));
    const res = await runDependencyInstallAsync(tmp, { spawn: spawnSpy });
    expect(res).toEqual({ ran: true, ok: true });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy).toHaveBeenCalledWith(
      "npm",
      ["install", "--no-audit", "--no-fund"],
      expect.objectContaining({ cwd: tmp }),
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("resolves { ran: true, ok: false } on non-zero exit with the same warning as the sync path", async () => {
    const syncRes = runDependencyInstall(tmp, { spawn: () => ({ status: 1 }) });
    const syncCalls = [...warnSpy.mock.calls];
    warnSpy.mockClear();
    const res = await runDependencyInstallAsync(tmp, { spawn: () => exitLater(fakeChild(), 1) });
    expect(syncRes).toEqual({ ran: true, ok: false });
    expect(res).toEqual({ ran: true, ok: false });
    expect(syncCalls).toHaveLength(1);
    expect(warnSpy.mock.calls).toEqual(syncCalls);
  });

  it("resolves { ran: true, ok: false, threw: true } when spawn throws, with the same warning as the sync path", async () => {
    const boom = () => {
      throw new Error("ENOENT npm");
    };
    const syncRes = runDependencyInstall(tmp, { spawn: boom });
    const syncCalls = [...warnSpy.mock.calls];
    warnSpy.mockClear();
    const p = runDependencyInstallAsync(tmp, { spawn: boom });
    await expect(p).resolves.toEqual({ ran: true, ok: false, threw: true });
    expect(syncRes).toEqual({ ran: true, ok: false, threw: true });
    expect(syncCalls).toHaveLength(1);
    expect(warnSpy.mock.calls).toEqual(syncCalls);
  });

  it("resolves { ran: true, ok: false, threw: true } when the child emits error, without rejecting", async () => {
    const p = runDependencyInstallAsync(tmp, {
      spawn: () => {
        const c = fakeChild();
        setImmediate(() => {
          c.emit("error", new Error("spawn npm ENOENT"));
          c.emit("close", null, null);
        });
        return c;
      },
    });
    await expect(p).resolves.toEqual({ ran: true, ok: false, threw: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("kills the child on timeout and resolves { ran: true, ok: false } within the bound", async () => {
    const child = fakeChild();
    const started = Date.now();
    const res = await runDependencyInstallAsync(tmp, { spawn: () => child, timeoutMs: 50 });
    const elapsed = Date.now() - started;
    expect(res).toEqual({ ran: true, ok: false });
    expect(child.kill).toHaveBeenCalled();
    expect(elapsed).toBeLessThan(2000);
  });

  it("keeps the event loop responsive while the install child is pending", async () => {
    const child = fakeChild();
    let settled = false;
    const p = runDependencyInstallAsync(tmp, { spawn: () => child, timeoutMs: 10_000 });
    p.then(() => {
      settled = true;
    });
    let timerFired = false;
    await new Promise((resolve) => {
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 20);
    });
    expect(timerFired).toBe(true);
    expect(settled).toBe(false);
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await expect(p).resolves.toEqual({ ran: true, ok: true });
  });

  // backlog.fix.attach-dependency-install-timeout-waits-for-exit — timeout ladder.
  // A child whose kill() records the signal and emits exit/close only for the signals listed.
  function stubbornChild(exitOn = []) {
    const child = fakeChild();
    child.kill = vi.fn((sig) => {
      if (exitOn.includes(sig)) {
        setImmediate(() => {
          child.emit("exit", null, sig);
          child.emit("close", null, sig);
        });
      }
      return true;
    });
    return child;
  }

  it("on timeout sends SIGTERM first and escalates to SIGKILL only after killGraceMs with no exit", async () => {
    const child = stubbornChild(["SIGKILL"]);
    const res = await runDependencyInstallAsync(tmp, { spawn: () => child, timeoutMs: 10, killGraceMs: 30 });
    expect(res).toEqual({ ran: true, ok: false });
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect([undefined, "SIGTERM"]).toContain(child.kill.mock.calls[0][0]);
    expect(child.kill.mock.calls[1][0]).toBe("SIGKILL");
  });

  it("on timeout stays pending until the child exits, then resolves { ran: true, ok: false } with no SIGKILL", async () => {
    const child = stubbornChild([]);
    let settled = false;
    const p = runDependencyInstallAsync(tmp, { spawn: () => child, timeoutMs: 10, killGraceMs: 5000 });
    p.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(settled).toBe(false);
    child.emit("exit", null, "SIGTERM");
    child.emit("close", null, "SIGTERM");
    await expect(p).resolves.toEqual({ ran: true, ok: false });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("bounded fallback: resolves { ran: true, ok: false, exitObserved: false } after SIGKILL when no exit event ever arrives, and warns the child may still be running", async () => {
    const child = stubbornChild([]);
    const started = Date.now();
    const p = runDependencyInstallAsync(tmp, { spawn: () => child, timeoutMs: 10, killGraceMs: 20 });
    await expect(p).resolves.toEqual({ ran: true, ok: false, exitObserved: false });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    const warned = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes("exit not observed") && m.includes("may still be running"))).toBe(true);
  });

  it("child exiting within the grace period: no SIGKILL is sent and the grace timer is cleared", async () => {
    const GRACE = 4321;
    const realSetTimeout = globalThis.setTimeout;
    const graceHandles = [];
    const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...rest) => {
      const h = realSetTimeout(fn, ms, ...rest);
      if (ms === GRACE) graceHandles.push(h);
      return h;
    });
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      const child = stubbornChild([undefined, "SIGTERM"]);
      const res = await runDependencyInstallAsync(tmp, { spawn: () => child, timeoutMs: 10, killGraceMs: GRACE });
      expect(res).toEqual({ ran: true, ok: false });
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
      expect(graceHandles).toHaveLength(1);
      expect(clearSpy).toHaveBeenCalledWith(graceHandles[0]);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it("escalation timers created after the timeout are unref'd", async () => {
    const GRACE = 23;
    const realSetTimeout = globalThis.setTimeout;
    const graceHandles = [];
    // Ref state is recorded at the moment unref() is called, while the timer is still live.
    // Reading hasRef() after the promise settles is not reliable: finish() clears the pending
    // fallback timer, and a cleared timer's hasRef() need not report false.
    const refStatesAtUnref = [];
    const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms, ...rest) => {
      const h = realSetTimeout(fn, ms, ...rest);
      if (ms === GRACE) {
        graceHandles.push(h);
        const realUnref = h.unref.bind(h);
        h.unref = () => {
          const out = realUnref();
          refStatesAtUnref.push(h.hasRef());
          return out;
        };
      }
      return h;
    });
    try {
      // Exits on SIGKILL: the grace timer fires, SIGKILL is sent and the fallback timer is created
      // (both with GRACE) before the exit is observed, so the result is the observed-exit shape.
      const child = stubbornChild(["SIGKILL"]);
      const res = await runDependencyInstallAsync(tmp, { spawn: () => child, timeoutMs: 10, killGraceMs: GRACE });
      expect(res).toEqual({ ran: true, ok: false });
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(graceHandles).toHaveLength(2);
      // One recorded state per GRACE handle proves unref() was called on both; each is false.
      expect(refStatesAtUnref).toEqual([false, false]);
    } finally {
      setSpy.mockRestore();
    }
  });
});
