// Mock tier: covers the temp HOME isolation of the MCP contract harness
// (backlog.feat.mcp-contract-harness-temp-home). Every git process this file
// spawns runs with a temp HOME and an explicit timeout.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildFixtureGitEnv,
  buildServerEnv,
  createTempFixture,
  cleanupTempFixture,
  fixtureHomeOf,
  createTestClient,
  closeTestClient,
  clientHomeOf,
  sweepTempState,
  callTool,
} from "../../packages/mcp-rks/__tests__/mcp-contract-helpers.mjs";

const ISOLATION_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "USERPROFILE"];
const SPAWN_TIMEOUT_MS = 15_000;
const SERVER_TEST_TIMEOUT_MS = 60_000;

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function makeTempHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tempHomeGitEnv(home) {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@test.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@test.com",
  };
}

function git(args, cwd, home) {
  return execFileSync("git", args, {
    cwd,
    env: tempHomeGitEnv(home),
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function commitCount(repoDir) {
  const home = makeTempHome("rks-count-home-");
  try {
    return Number(git(["rev-list", "--count", "HEAD"], repoDir, home).trim());
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function withInheritedHome(home, fn) {
  const saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  process.env.GIT_CONFIG_GLOBAL = path.join(home, ".gitconfig");
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function collectRefusals(keys, attempt) {
  const outcomes = [];
  for (const key of keys) {
    try {
      attempt(key);
      outcomes.push({ key, threw: false, message: "" });
    } catch (err) {
      outcomes.push({ key, threw: true, message: String(err && err.message) });
    }
  }
  return outcomes;
}

describe("mcp-contract harness env builders", () => {
  it("buildFixtureGitEnv pins the HOME family to the temp home", () => {
    const home = path.join(os.tmpdir(), "rks-builder-home-fixed");
    const env = buildFixtureGitEnv(home);
    expect(env.HOME).toBe(home);
    expect(env.XDG_CONFIG_HOME).toBe(home);
    expect(isInside(home, env.GIT_CONFIG_GLOBAL)).toBe(true);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_AUTHOR_NAME).toBe("test");
    expect(env.GIT_COMMITTER_NAME).toBe("test");
  });

  it("buildServerEnv pins the HOME family to the temp home and passes other caller keys through", () => {
    const home = path.join(os.tmpdir(), "rks-server-home-fixed");
    const projectRoot = path.join(os.tmpdir(), "rks-server-root-fixed");
    const env = buildServerEnv({ projectRoot, home, env: { RKS_QA_PASSTHROUGH: "kept" } });
    expect(env.HOME).toBe(home);
    expect(env.XDG_CONFIG_HOME).toBe(home);
    expect(isInside(home, env.GIT_CONFIG_GLOBAL)).toBe(true);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
    expect(env.RKS_QA_PASSTHROUGH).toBe("kept");
  });

  it("buildServerEnv sets no RKS_SKIP_REVIEWER_MODE for the spawned server", () => {
    const saved = process.env.RKS_SKIP_REVIEWER_MODE;
    delete process.env.RKS_SKIP_REVIEWER_MODE;
    try {
      const home = path.join(os.tmpdir(), "rks-server-home-fixed");
      const projectRoot = path.join(os.tmpdir(), "rks-server-root-fixed");
      const env = buildServerEnv({ projectRoot, home });
      expect(env.ROUTEKIT_PROJECT_ROOT).toBe(projectRoot);
      expect(Object.keys(env).filter((key) => key === "RKS_SKIP_REVIEWER_MODE")).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.RKS_SKIP_REVIEWER_MODE;
      else process.env.RKS_SKIP_REVIEWER_MODE = saved;
    }
  });

  it("buildServerEnv throws for every HOME-family key in env", () => {
    const home = path.join(os.tmpdir(), "rks-server-home-fixed");
    const projectRoot = path.join(os.tmpdir(), "rks-server-root-fixed");
    const outcomes = collectRefusals(ISOLATION_KEYS, (key) =>
      buildServerEnv({ projectRoot, home, env: { [key]: "/somewhere-else" } }),
    );
    expect(outcomes.map((o) => o.key)).toEqual(ISOLATION_KEYS);
    expect(outcomes.filter((o) => !o.threw).map((o) => o.key)).toEqual([]);
    expect(outcomes.filter((o) => !o.message.includes(o.key)).map((o) => o.key)).toEqual([]);
  });
});

describe("createTempFixture temp HOME", () => {
  it("gives the fixture git a temp HOME under os.tmpdir that is not the real home", () => {
    const dir = createTempFixture();
    try {
      const home = fixtureHomeOf(dir);
      expect(typeof home).toBe("string");
      expect(fs.statSync(home).isDirectory()).toBe(true);
      expect(isInside(os.tmpdir(), home)).toBe(true);
      expect(path.resolve(home)).not.toBe(path.resolve(os.homedir()));
      expect(isInside(dir, home)).toBe(false);
    } finally {
      cleanupTempFixture(dir);
    }
  });

  it("commits the fixture when the inherited HOME carries a gitconfig that breaks every commit", async () => {
    const poison = makeTempHome("rks-poison-home-");
    const control = makeTempHome("rks-poison-control-");
    let dir;
    try {
      fs.writeFileSync(
        path.join(poison, ".gitconfig"),
        "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n",
      );
      git(["init", "-q"], control, poison);
      let controlCommitFailed = false;
      try {
        git(["commit", "--allow-empty", "-q", "-m", "control"], control, poison);
      } catch {
        controlCommitFailed = true;
      }
      expect(controlCommitFailed).toBe(true);

      dir = await withInheritedHome(poison, () => createTempFixture());
      expect(commitCount(dir)).toBe(1);
    } finally {
      if (dir) cleanupTempFixture(dir);
      fs.rmSync(poison, { recursive: true, force: true });
      fs.rmSync(control, { recursive: true, force: true });
    }
  });

  it("commits the fixture when the inherited HOME does not exist", async () => {
    const missing = path.join(os.tmpdir(), `rks-missing-home-${process.pid}-${Date.now()}`);
    let dir;
    try {
      expect(fs.existsSync(missing)).toBe(false);
      dir = await withInheritedHome(missing, () => createTempFixture());
      expect(commitCount(dir)).toBe(1);
    } finally {
      if (dir) cleanupTempFixture(dir);
    }
  });

  it("cleanupTempFixture removes the fixture temp HOME", () => {
    const dir = createTempFixture();
    const home = fixtureHomeOf(dir);
    const existedBeforeCleanup = fs.existsSync(home);
    cleanupTempFixture(dir);
    expect(existedBeforeCleanup).toBe(true);
    expect(fs.existsSync(home)).toBe(false);
  });
});

describe("createTestClient temp HOME", () => {
  it(
    "passes the transport an env whose HOME family points at the client temp home",
    async () => {
      const dir = createTempFixture();
      let session;
      try {
        session = await createTestClient({ projectRoot: dir });
        const home = clientHomeOf(session.transport);
        const env = session.transport._serverParams.env;
        expect(fs.statSync(home).isDirectory()).toBe(true);
        expect(isInside(os.tmpdir(), home)).toBe(true);
        expect(path.resolve(home)).not.toBe(path.resolve(os.homedir()));
        expect(env.HOME).toBe(home);
        expect(env.XDG_CONFIG_HOME).toBe(home);
        expect(isInside(home, env.GIT_CONFIG_GLOBAL)).toBe(true);
        expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      } finally {
        if (session) await closeTestClient(session);
        cleanupTempFixture(dir);
      }
    },
    SERVER_TEST_TIMEOUT_MS,
  );

  it(
    "rejects every HOME-family key in opts.env",
    async () => {
      const dir = createTempFixture();
      const outcomes = [];
      try {
        for (const key of ISOLATION_KEYS) {
          try {
            const session = await createTestClient({ projectRoot: dir, env: { [key]: "/somewhere-else" } });
            await closeTestClient(session);
            outcomes.push({ key, threw: false, message: "" });
          } catch (err) {
            outcomes.push({ key, threw: true, message: String(err && err.message) });
          }
        }
      } finally {
        cleanupTempFixture(dir);
      }
      expect(outcomes.map((o) => o.key)).toEqual(ISOLATION_KEYS);
      expect(outcomes.filter((o) => !o.threw).map((o) => o.key)).toEqual([]);
      expect(outcomes.filter((o) => !o.message.includes(o.key)).map((o) => o.key)).toEqual([]);
    },
    SERVER_TEST_TIMEOUT_MS,
  );

  it(
    "closeTestClient removes the client temp HOME",
    async () => {
      const dir = createTempFixture();
      try {
        const session = await createTestClient({ projectRoot: dir });
        const home = clientHomeOf(session.transport);
        const existedWhileOpen = fs.existsSync(home);
        await closeTestClient(session);
        expect(existedWhileOpen).toBe(true);
        expect(fs.existsSync(home)).toBe(false);
      } finally {
        cleanupTempFixture(dir);
      }
    },
    SERVER_TEST_TIMEOUT_MS,
  );
});

describe("token gate and boot hooks check armed (backlog.fix.test-suite-takes-real-governor-tokens)", () => {
  const FIXTURE_MARKER = new URL(
    "../../packages/mcp-rks/__tests__/fixtures/test-project/.routekit/hooks/fixture-hooks-present.json",
    import.meta.url,
  );
  const FIXED_HOME = path.join(os.tmpdir(), "rks-server-home-fixed");
  const FIXED_ROOT = path.join(os.tmpdir(), "rks-server-root-fixed");
  const testModeKeys = (env) => Object.keys(env).filter((key) => key === "NODE_ENV" || key === "RKS_TEST_MODE");

  // Simulates the test runner's inherited values while fn builds the env, then restores them.
  function withInheritedTestMode(fn) {
    const saved = { NODE_ENV: process.env.NODE_ENV, RKS_TEST_MODE: process.env.RKS_TEST_MODE };
    Object.assign(process.env, { NODE_ENV: "test", RKS_TEST_MODE: "1" });
    try {
      return fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it("buildServerEnv drops an inherited NODE_ENV=test and RKS_TEST_MODE=1", () => {
    const env = withInheritedTestMode(() => buildServerEnv({ projectRoot: FIXED_ROOT, home: FIXED_HOME }));
    expect(testModeKeys(env)).toEqual([]);
    expect(env.ROUTEKIT_PROJECT_ROOT).toBe(FIXED_ROOT);
  });

  it("buildServerEnv passes NODE_ENV and RKS_TEST_MODE given in opts.env through", () => {
    const env = withInheritedTestMode(() =>
      buildServerEnv({ projectRoot: FIXED_ROOT, home: FIXED_HOME, env: { NODE_ENV: "production", RKS_TEST_MODE: "0" } }),
    );
    expect(env.NODE_ENV).toBe("production");
    expect(env.RKS_TEST_MODE).toBe("0");
  });

  it("buildServerEnv pins RKS_REGISTRY_PATH to a file in the temp HOME, also over a path given in opts.env", () => {
    const env = buildServerEnv({
      projectRoot: FIXED_ROOT,
      home: FIXED_HOME,
      env: { RKS_REGISTRY_PATH: path.join(FIXED_ROOT, "other-registry.jsonl") },
    });
    expect(env.RKS_REGISTRY_PATH).toBe(path.join(FIXED_HOME, "registry.jsonl"));
  });

  // QA pass 9: a spawned contract server resolves test-project on loadContext's override branch
  // (packages/mcp-rks/src/project-context.mjs: overrideRoot && projectId === selfProjectId), which never
  // loads the project registry. These two keys are that branch's precondition, and they win over values
  // inherited from the runner, so a server spawned under node --test (where the RKS_REGISTRY_PATH pin is
  // inert) still does not read the live registry for test-project.
  it("buildServerEnv pins ROUTEKIT_PROJECT_ID to test-project and ROUTEKIT_PROJECT_ROOT to the projectRoot, over inherited values", () => {
    const saved = { id: process.env.ROUTEKIT_PROJECT_ID, root: process.env.ROUTEKIT_PROJECT_ROOT };
    process.env.ROUTEKIT_PROJECT_ID = "routekit-shell-core";
    process.env.ROUTEKIT_PROJECT_ROOT = path.join(os.tmpdir(), "rks-inherited-root");
    let env;
    try {
      env = buildServerEnv({ projectRoot: FIXED_ROOT, home: FIXED_HOME });
    } finally {
      if (saved.id === undefined) delete process.env.ROUTEKIT_PROJECT_ID;
      else process.env.ROUTEKIT_PROJECT_ID = saved.id;
      if (saved.root === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT;
      else process.env.ROUTEKIT_PROJECT_ROOT = saved.root;
    }
    expect(env.ROUTEKIT_PROJECT_ID).toBe("test-project");
    expect(env.ROUTEKIT_PROJECT_ROOT).toBe(FIXED_ROOT);
  });

  it("the contract fixture and a createTempFixture copy carry .routekit/hooks", () => {
    expect(fs.existsSync(FIXTURE_MARKER)).toBe(true);
    const dir = createTempFixture();
    try {
      expect(fs.statSync(path.join(dir, ".routekit", "hooks")).isDirectory()).toBe(true);
      expect(fs.existsSync(path.join(dir, ".routekit", "hooks", "fixture-hooks-present.json"))).toBe(true);
    } finally {
      cleanupTempFixture(dir);
    }
  });

  it(
    "a server spawned by createTestClient on a createTempFixture copy passes the boot hooks check with neither value set",
    async () => {
      const dir = createTempFixture();
      let session;
      try {
        // createTestClient builds the transport env synchronously, so the inherited values are in
        // process.env when buildServerEnv runs.
        session = await withInheritedTestMode(() => createTestClient({ projectRoot: dir }));
        const env = session.transport._serverParams.env;
        expect(testModeKeys(env)).toEqual([]);
        const result = await callTool(session.client, "rks_guardrails_status", { projectId: "test-project" });
        expect(result.parsed?.ok).toBe(true);
        const pid = session.transport.pid;
        expect(typeof pid).toBe("number");
        expect(() => process.kill(pid, 0)).not.toThrow();
      } finally {
        if (session) await closeTestClient(session);
        cleanupTempFixture(dir);
      }
    },
    SERVER_TEST_TIMEOUT_MS,
  );
});

describe("module-level sweep", () => {
  it(
    "sweepTempState removes the temp HOMEs of fixtures and clients not yet cleaned up",
    async () => {
      const dir = createTempFixture();
      const fixtureHome = fixtureHomeOf(dir);
      const session = await createTestClient({ projectRoot: dir });
      const clientHome = clientHomeOf(session.transport);
      try {
        await sweepTempState();
        expect(fs.existsSync(fixtureHome)).toBe(false);
        expect(fs.existsSync(clientHome)).toBe(false);
      } finally {
        await closeTestClient(session);
        cleanupTempFixture(dir);
      }
    },
    SERVER_TEST_TIMEOUT_MS,
  );
});
