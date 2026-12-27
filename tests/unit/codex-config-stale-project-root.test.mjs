/**
 * backlog.fix.codex-config-preserves-stale-project-root
 *
 * normalizeCodexServer (packages/cli/src/project/bootstrap.mjs) shapes every server that
 * ensureCodexConfig writes to .codex/config.toml. An absolute ROUTEKIT_PROJECT_ROOT or
 * RKS_PROJECT_ROOT that does not realpath-resolve to projectRoot is replaced with projectRoot. A matching absolute root,
 * a relative value, a single dot and an absent key behave as before, and other env keys are kept.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { normalizeCodexServer } from "../../packages/cli/src/project/bootstrap.mjs";

const ARGS = ["/shell/packages/mcp-rks/bin/mcp-rks.mjs"];

let tmp;
let projectRoot;

function makeServer(env) {
  return { command: "node", args: [...ARGS], cwd: ".", env };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-stale-root-"));
  projectRoot = path.join(tmp, "child");
  fs.mkdirSync(projectRoot);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("normalizeCodexServer stale ROUTEKIT_PROJECT_ROOT", () => {
  it("replaces a nonexistent absolute ROUTEKIT_PROJECT_ROOT with projectRoot", () => {
    const stale = path.join(tmp, "moved-away", "child");
    expect(fs.existsSync(stale)).toBe(false);
    const out = normalizeCodexServer(makeServer({ ROUTEKIT_PROJECT_ROOT: stale }), projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
  });

  it("replaces an absolute ROUTEKIT_PROJECT_ROOT naming a different existing directory", () => {
    const other = path.join(tmp, "other");
    fs.mkdirSync(other);
    const out = normalizeCodexServer(makeServer({ ROUTEKIT_PROJECT_ROOT: other }), projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).not.toBe(other);
  });

  it("keeps an absolute ROUTEKIT_PROJECT_ROOT that realpath-resolves to projectRoot", () => {
    const real = fs.realpathSync(projectRoot);
    const out = normalizeCodexServer(makeServer({ ROUTEKIT_PROJECT_ROOT: real }), projectRoot);
    expect(path.isAbsolute(real)).toBe(true);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(real);
  });

  it("replaces a dot ROUTEKIT_PROJECT_ROOT with projectRoot as before", () => {
    const out = normalizeCodexServer(makeServer({ ROUTEKIT_PROJECT_ROOT: "." }), projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
    expect(out.cwd).toBe(projectRoot);
  });

  it("fills an absent ROUTEKIT_PROJECT_ROOT with projectRoot as before", () => {
    const out = normalizeCodexServer(makeServer({ ROUTEKIT_PROJECT_ID: "child-app" }), projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ID).toBe("child-app");
  });

  it("leaves a relative ROUTEKIT_PROJECT_ROOT other than dot unchanged", () => {
    const relative = path.join("sub", "dir");
    const out = normalizeCodexServer(makeServer({ ROUTEKIT_PROJECT_ROOT: relative }), projectRoot);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(relative);
  });

  it("preserves other env keys and server fields when replacing a stale root", () => {
    const stale = path.join(tmp, "gone");
    const input = makeServer({
      ROUTEKIT_PROJECT_ROOT: stale,
      ROUTEKIT_PROJECT_ID: "child-app",
      RKS_VIA_DEFAULT: "ide",
      CUSTOM_FLAG: "1",
    });
    const out = normalizeCodexServer(input, projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ID).toBe("child-app");
    expect(out.env.RKS_VIA_DEFAULT).toBe("ide");
    expect(out.env.CUSTOM_FLAG).toBe("1");
    expect(out.command).toBe("node");
    expect(out.args).toEqual(ARGS);
  });

  it("does not mutate the input server or its env", () => {
    const stale = path.join(tmp, "gone");
    const input = makeServer({ ROUTEKIT_PROJECT_ROOT: stale, ROUTEKIT_PROJECT_ID: "child-app" });
    const out = normalizeCodexServer(input, projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
    expect(input.env.ROUTEKIT_PROJECT_ROOT).toBe(stale);
    expect(input.cwd).toBe(".");
    expect(out.env).not.toBe(input.env);
  });
});

describe("normalizeCodexServer stale RKS_PROJECT_ROOT", () => {
  it("replaces a nonexistent absolute RKS_PROJECT_ROOT with projectRoot", () => {
    const stale = path.join(tmp, "moved-away", "child");
    expect(fs.existsSync(stale)).toBe(false);
    const out = normalizeCodexServer(
      makeServer({ ROUTEKIT_PROJECT_ROOT: projectRoot, RKS_PROJECT_ROOT: stale }),
      projectRoot,
    );
    expect(out.env.RKS_PROJECT_ROOT).toBe(projectRoot);
    expect(out.env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
  });

  it("replaces an absolute RKS_PROJECT_ROOT naming a different existing directory", () => {
    const other = path.join(tmp, "other");
    fs.mkdirSync(other);
    const out = normalizeCodexServer(makeServer({ RKS_PROJECT_ROOT: other }), projectRoot);
    expect(out.env.RKS_PROJECT_ROOT).toBe(projectRoot);
    expect(out.env.RKS_PROJECT_ROOT).not.toBe(other);
  });

  it("keeps an absolute RKS_PROJECT_ROOT that realpath-resolves to projectRoot", () => {
    const real = fs.realpathSync(projectRoot);
    const out = normalizeCodexServer(makeServer({ RKS_PROJECT_ROOT: real }), projectRoot);
    expect(path.isAbsolute(real)).toBe(true);
    expect(out.env.RKS_PROJECT_ROOT).toBe(real);
  });
});
