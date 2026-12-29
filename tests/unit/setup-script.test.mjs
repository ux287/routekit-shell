import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, chmodSync, symlinkSync, readdirSync, renameSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { tmpdir } from "os";

// The whole existing suite drives runSetup through an INJECTED runner and never reaches the real
// spawnSync, so mocking node:child_process here is inert for those tests. It exists solely so the
// defaultRunner forwarding test (below) can inspect what spawnSync received without spawning.
// backlog.feat.setup-embed-untimed-runner
vi.mock("node:child_process", () => ({ spawnSync: vi.fn(() => ({ status: 0, error: null })) }));
import { spawnSync } from "node:child_process";
import { ensureEnv, ensureMcpJson, readProjectId, runSetup, shouldDisablePush, defaultRunner, checkCloneHealth, ensureDispatchUserActor, loadDispatchActorReader } from "../../scripts/setup.mjs";
// backlog.fix.dispatch-user-actor-not-from-project-env AC16: the real dispatch actor reader, passed to
// ensureDispatchUserActor and runSetup where root is a temp dir with no packages/cli/src/cli/dispatch.js.
import * as dispatchModule from "../../packages/cli/src/cli/dispatch.js";
// backlog.fix.setup-actor-value-not-logged AC6: the default export, so vi.spyOn reaches dispatch.js's fs.readFileSync.
import nodeFs from "node:fs";
const REAL_READER = { userActorConfigPath: dispatchModule.userActorConfigPath, readUserActorConfig: dispatchModule.readUserActorConfig };

// Unit coverage for the turnkey `npm run setup` onboarding script. The pure file logic
// (ensureEnv / ensureMcpJson / readProjectId) is tested directly in a temp dir. The spawn
// side-effects (dev:link, add-existing, rag init/embed) are asserted via an INJECTED runner
// that records intent — never executed, so no real child process is ever spawned. RAG indexing
// is key-free, so the keyless non-interactive path runs those spawns too; only LLM-backed tools
// and the MCP server need a credential (checked at server boot, not here).

const ENV_EXAMPLE = [
  "ROUTEKIT_LLM_PROVIDER=anthropic",
  "ROUTEKIT_LLM_MODEL=claude-sonnet-4-6",
  "ANTHROPIC_API_KEY=",
  "",
  "# ROUTEKIT_LLM_PROVIDER is optional — inferred from whichever key is set.",
  "",
].join("\n");
const MCP_EXAMPLE = '{\n  "mcpServers": {}\n}\n';
const SETUP_MJS = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/setup.mjs");

// Mock captured-git reader: simulate origin URL, working-tree cleanliness, and origin/staging
// presence — so runSetup's git-posture step is deterministic and spawns no real git.
// `branch` DEFAULTS TO "main" — i.e. NOT detached — so every pre-existing call site below keeps its
// current behavior. Before backlog.fix.setup-preserve-detached-head-pin these args fell through to
// `{ stdout: "", status: 0 }`, which is also non-detached, so the default is behavior-preserving by
// construction. Pass branch: "HEAD" to simulate a tag-pinned clone.
function mockGit({ origin = "", staging = true, dirty = false, branch = "main", described = "v0.4.2" } = {}) {
  return (args) => {
    if (args[0] === "remote" && args[1] === "get-url") return { stdout: origin, status: origin ? 0 : 1 };
    if (args[0] === "status") return { stdout: dirty ? " M somefile\n" : "", status: 0 };
    if (args[0] === "ls-remote") return { stdout: staging ? "deadbeef\trefs/heads/staging\n" : "", status: 0 };
    // Status 0 even when detached — that success is exactly what made status-based checks wrong.
    if (args[0] === "rev-parse") return { stdout: `${branch}\n`, status: 0 };
    if (args[0] === "describe") return { stdout: described ? `${described}\n` : "", status: 0 };
    return { stdout: "", status: 0 };
  };
}

let root;
// backlog.fix.dispatch-user-actor-not-from-project-env: every test runs with HOME, USERPROFILE and
// XDG_CONFIG_HOME pointing at a temp dir under os.tmpdir(), so runSetup's default userEnv
// (process.env) and ensureDispatchUserActor's default env never reach the real ~/.config/routekit.
let userHome;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rks-setup-"));
  userHome = mkdtempSync(join(tmpdir(), "rks-setup-home-"));
  vi.stubEnv("HOME", userHome);
  vi.stubEnv("USERPROFILE", userHome);
  vi.stubEnv("XDG_CONFIG_HOME", join(userHome, ".config"));
  vi.stubEnv("RKS_DISPATCH_USER_ACTOR", "");
  writeFileSync(join(root, ".env.example"), ENV_EXAMPLE);
  writeFileSync(join(root, ".mcp.json.example"), MCP_EXAMPLE);
  mkdirSync(join(root, ".rks"), { recursive: true });
  writeFileSync(join(root, ".rks", "project.json"), JSON.stringify({ id: "routekit-shell-core" }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (userHome) rmSync(userHome, { recursive: true, force: true });
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("ensureEnv — template copy + key write", () => {
  it("creates .env from .env.example when absent (no key)", () => {
    const r = ensureEnv(root, {});
    expect(existsSync(join(root, ".env"))).toBe(true);
    expect(r).toEqual({ hasKey: false, action: "created-no-key" });
  });

  it("writes ANTHROPIC_API_KEY when a key is provided (interactive path)", () => {
    const r = ensureEnv(root, { key: "sk-ant-TESTKEY" });
    expect(readFileSync(join(root, ".env"), "utf8")).toMatch(/^ANTHROPIC_API_KEY=sk-ant-TESTKEY$/m);
    expect(r).toEqual({ hasKey: true, action: "created-with-key" });
  });
});

describe("ensureEnv — idempotency (never clobber an existing .env)", () => {
  it("preserves an existing keyed .env byte-for-byte and does NOT write the offered key", () => {
    const existing = "ANTHROPIC_API_KEY=sk-ant-MINE\nCUSTOM=1\n";
    writeFileSync(join(root, ".env"), existing);
    const r = ensureEnv(root, { key: "sk-ant-SHOULD-NOT-WRITE" });
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(existing);
    expect(r).toEqual({ hasKey: true, action: "preserved" });
  });

  it("preserves an existing keyless .env and reports hasKey=false", () => {
    const existing = "ANTHROPIC_API_KEY=\nFOO=bar\n";
    writeFileSync(join(root, ".env"), existing);
    const r = ensureEnv(root, {});
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(existing);
    expect(r).toEqual({ hasKey: false, action: "preserved" });
  });
});

describe("ensureMcpJson", () => {
  it("creates .mcp.json from template when absent", () => {
    expect(ensureMcpJson(root, {})).toEqual({ action: "created" });
    expect(existsSync(join(root, ".mcp.json"))).toBe(true);
  });

  it("leaves an existing .mcp.json untouched", () => {
    const existing = '{"custom":true}\n';
    writeFileSync(join(root, ".mcp.json"), existing);
    expect(ensureMcpJson(root, {})).toEqual({ action: "preserved" });
    expect(readFileSync(join(root, ".mcp.json"), "utf8")).toBe(existing);
  });
});

describe("readProjectId", () => {
  // backlog.fix.published-tests-upstream-coupled — AC1/AC6.
  //
  // publish.mjs:216 rewrites the identity WHOLESALE inside scripts/setup.mjs
  // (`s.split(from).join(to)`) but does NOT rewrite tests/**. A test-side literal compared
  // against a value produced by that source therefore AGREES upstream and DISAGREES on the
  // mirror — the asymmetry that left the public mirror's CI red for ten consecutive days.
  //
  // The expectation is derived from the source instead, using the two INDEPENDENT executable
  // sites in scripts/setup.mjs:
  //   :76  `....id || "routekit-shell-core";`  DERIVATION site — the fallback never reaches it
  //   :78  `return "routekit-shell-core";`     EXERCISED site — the catch branch it does reach
  // Deriving from :76 while exercising :78 is what makes AC1 and AC6 jointly satisfiable: the
  // whole-file rewrite moves BOTH (so this stays green in the snapshot), while a single-site
  // mutation of :78 moves only the actual (so it goes red). Collapsing them into one site
  // would compare a value against itself and prove nothing.

  // Matches :76 ONLY — :78 has no `.id ||` prefix, and :73/:108/:111 are prose comments.
  const DERIVATION_SITE = /\.id\s*\|\|\s*"([^"]+)"/;
  // Matches :78 ONLY — line-anchored on WHATEVER identity the source currently carries, so it
  // lands in either topology. Under /m the `$` anchor is end-of-LINE, which is the scope
  // wanted here. Built per-call rather than as a constant, because a pattern hardcoded to the
  // upstream literal matches NOTHING in the published snapshot, where the source is already
  // rewritten — and a control that silently matches nothing proves nothing.
  const exercisedSitePattern = (identity) =>
    new RegExp(`^(\\s*return )"${identity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}";$`, "m");

  const identityFromDerivationSite = (src) => {
    const m = src.match(DERIVATION_SITE);
    // A miss is a hard failure, never a silent default: the expectation has to be an
    // OBSERVATION of the source, not a guess about it.
    if (!m) throw new Error("AC1: could not read the identity from the derivation site of setup.mjs");
    return m[1];
  };

  const loadFrom = async (src, name) => {
    const p = join(root, name);
    writeFileSync(p, src);
    return import(pathToFileURL(p).href);
  };

  it("reads the id from .rks/project.json", () => {
    // Round trip: the beforeEach writes this id into the fixture and readProjectId reads it
    // back. Both sides are test-side, so it agrees in the snapshot too. Correct as it stands.
    expect(readProjectId(root)).toBe("routekit-shell-core");
  });

  it("falls back to routekit-shell-core when project.json is missing", () => {
    rmSync(join(root, ".rks", "project.json"));
    expect(readProjectId(root)).toBe(identityFromDerivationSite(readFileSync(SETUP_MJS, "utf8")));
  });

  it("AC6 — a project.json id that is neither identity is returned verbatim", () => {
    // Proves the project.json path is observably DISTINCT from the fallback path, so the
    // assertion above cannot be passing because both paths return the same thing.
    writeFileSync(join(root, ".rks", "project.json"), JSON.stringify({ id: "sentinel-neither-core-nor-mirror" }));
    expect(readProjectId(root)).toBe("sentinel-neither-core-nor-mirror");
  });

  it("AC1 — the fallback assertion survives the publish identity rewrite (whole-file)", async () => {
    // The rewrite publish.mjs:216 actually performs. It moves :76 and :78 TOGETHER, so
    // expected and actual both become the to-value and the assertion still holds.
    const src = readFileSync(SETUP_MJS, "utf8");
    const current = identityFromDerivationSite(src);
    // Rewrite whatever identity the source CURRENTLY carries to a synthetic marker — the same
    // whole-file split/join publish.mjs:216 performs. Hardcoding the upstream literal here
    // would make this control itself upstream-coupled: in the published snapshot the source is
    // ALREADY rewritten, so that split is a no-op and the case fails on the mirror. It did,
    // until the portability guard in tests/integration caught it.
    const rewritten = src.split(current).join("REWRITTEN-IDENTITY");
    expect(rewritten).not.toBe(src); // the rewrite is not a no-op, in EITHER topology
    const mod = await loadFrom(rewritten, "setup-identity-rewritten.mjs");
    rmSync(join(root, ".rks", "project.json"), { force: true });
    expect(identityFromDerivationSite(rewritten)).toBe("REWRITTEN-IDENTITY");
    expect(mod.readProjectId(root)).toBe(identityFromDerivationSite(rewritten));
  });

  it("AC6 — the fallback assertion FAILS under a SINGLE-SITE mutation of the exercised site", async () => {
    // The control that makes the AC1 case non-vacuous. Mutating ONLY :78 leaves the :76
    // derivation site untouched, so expected and actual diverge and the assertion must fail.
    // A whole-file split/join would move both and pass while proving nothing — which is why
    // this control is a single-site mutation and the case above is not.
    const src = readFileSync(SETUP_MJS, "utf8");
    const current = identityFromDerivationSite(src);
    const mutated = src.replace(exercisedSitePattern(current), '$1"MUTATED-EXERCISED-SITE";');
    expect(mutated).not.toBe(src); // the mutation actually applied — a no-op would prove nothing
    expect(identityFromDerivationSite(mutated)).toBe(current); // :76 untouched
    const mod = await loadFrom(mutated, "setup-single-site-mutated.mjs");
    rmSync(join(root, ".rks", "project.json"), { force: true });
    expect(mod.readProjectId(root)).toBe("MUTATED-EXERCISED-SITE");
    expect(mod.readProjectId(root)).not.toBe(identityFromDerivationSite(mutated));
  });
});

describe("runSetup — spawn intent via injected runner (no real execution)", () => {
  it("WOULD run dev:link, rag init + embed, then land on staging", async () => {
    const calls = [];
    const r = await runSetup({
      root,
      isTTY: true,
      // AC14: the dispatch-actor prompt must never read real stdin under test.
      promptActor: async () => null,
      promptKey: async () => "sk-ant-TESTKEY",
      runner: (cmd, args) => calls.push([cmd, ...args]),
      // branch stated EXPLICITLY: this test must not depend on the unmatched-args fallthrough for
      // rev-parse. It is the happy path, so it has to be unambiguously on a branch.
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", staging: true, dirty: false, branch: "main" }),
      log: () => {},
    });
    expect(r.ok).toBe(true);
    expect(r.ranSpawns).toBe(true);
    expect(calls).toEqual([
      ["npm", "run", "dev:link"],
      ["routekit", "project", "add-existing", "--id", "routekit-shell-core", "--stack", "routekit-shell", "--path", root],
      ["routekit", "rag", "init", "routekit-shell-core"],
      ["routekit", "rag", "embed", "routekit-shell-core"],
      ["git", "fetch", "origin", "staging"],
      ["git", "checkout", "-B", "staging", "--track", "origin/staging"],
    ]);
    // private -core clone → push is NOT disabled (no `git remote set-url` call)
    expect(calls.some((c) => c[0] === "git" && c[1] === "remote")).toBe(false);
    expect(readFileSync(join(root, ".env"), "utf8")).toMatch(/ANTHROPIC_API_KEY=sk-ant-TESTKEY/);
  });

  it("registers with `add-existing` (not `attach`/`init`) AFTER dev:link and BEFORE rag init", async () => {
    const calls = [];
    await runSetup({
      root,
      isTTY: true,
      // AC14: the dispatch-actor prompt must never read real stdin under test.
      promptActor: async () => null,
      promptKey: async () => "sk-ant-TESTKEY",
      runner: (cmd, args) => calls.push([cmd, ...args]),
      gitCapture: mockGit({ staging: false }),
      log: () => {},
    });
    const linkIdx = calls.findIndex((c) => c[0] === "npm" && c[2] === "dev:link");
    const registerIdx = calls.findIndex((c) => c[0] === "routekit" && c[1] === "project");
    const ragInitIdx = calls.findIndex((c) => c[0] === "routekit" && c[1] === "rag" && c[2] === "init");
    // load-bearing order: registration needs `routekit` on PATH (from dev:link) and must populate
    // the registry before rag init can resolve the project.
    expect(linkIdx).toBeGreaterThanOrEqual(0);
    expect(registerIdx).toBeGreaterThan(linkIdx);
    expect(ragInitIdx).toBeGreaterThan(registerIdx);
    expect(calls[registerIdx]).toEqual([
      "routekit", "project", "add-existing", "--id", "routekit-shell-core", "--stack", "routekit-shell", "--path", root,
    ]);
    // must be the pure registry upsert `add-existing` — never `attach` (self-copies skills on a
    // self-hosting clone → ENOENT) or `init` (throws ensureEmptyDirectory on a populated clone)
    expect(calls.some((c) => c[1] === "project" && (c[2] === "attach" || c[2] === "init"))).toBe(false);
  });

  it("is idempotent — an existing keyed .env skips the prompt but still links + builds the KG", async () => {
    writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-EXISTING\n");
    let prompted = false;
    const calls = [];
    const r = await runSetup({
      root,
      isTTY: true,
      // AC14: the dispatch-actor prompt must never read real stdin under test.
      promptActor: async () => null,
      promptKey: async () => {
        prompted = true;
        return "sk-ant-NEW";
      },
      runner: (cmd, args) => calls.push([cmd, ...args]),
      gitCapture: mockGit({ staging: false }),
      log: () => {},
    });
    expect(prompted).toBe(false);
    expect(readFileSync(join(root, ".env"), "utf8")).toBe("ANTHROPIC_API_KEY=sk-ant-EXISTING\n");
    expect(r.ranSpawns).toBe(true);
    expect(calls[0]).toEqual(["npm", "run", "dev:link"]);
  });

  it("keyless non-interactive: still runs the four key-free spawns, warns a key is needed later", async () => {
    const calls = [];
    const warns = [];
    const r = await runSetup({
      root,
      isTTY: false,
      runner: (c, a) => calls.push([c, ...a]),
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", staging: false }),
      log: () => {},
      warn: (m) => warns.push(String(m)),
    });
    expect(r.ranSpawns).toBe(true);
    expect(existsSync(join(root, ".env"))).toBe(true);
    // RAG indexing is key-free: the four spawns run in order even with no API key. With no
    // origin/staging there is no git-posture spawn, so these four are the COMPLETE spawn set —
    // the regression guard that no credential-consuming step is attempted without a key.
    expect(calls).toEqual([
      ["npm", "run", "dev:link"],
      ["routekit", "project", "add-existing", "--id", "routekit-shell-core", "--stack", "routekit-shell", "--path", root],
      ["routekit", "rag", "init", "routekit-shell-core"],
      ["routekit", "rag", "embed", "routekit-shell-core"],
    ]);
    // Warn-only gate: points at the key-free rebuild path and flags the credential needed later.
    expect(warns.join("\n")).toMatch(/rag:embed/);
    expect(warns.join("\n")).toMatch(/ANTHROPIC_API_KEY/);
  });
});

describe("shouldDisablePush — pull-only discriminator (survives publish identity rewrite)", () => {
  it("disables push for the PUBLIC mirror, keeps it for the private -core repo", () => {
    expect(shouldDisablePush("git@github.com:ux287/routekit-shell.git")).toBe(true);
    expect(shouldDisablePush("https://github.com/ux287/routekit-shell")).toBe(true);
    expect(shouldDisablePush("git@github.com:ux287/routekit-shell-core.git")).toBe(false);
    expect(shouldDisablePush("https://github.com/ux287/routekit-shell-core")).toBe(false);
    expect(shouldDisablePush("")).toBe(false);
  });

  it("POST-PUBLISH-REWRITE GUARD: discriminator survives publish.mjs's identity rewrite", async () => {
    // publish.mjs rewrites `routekit-shell-core` -> `routekit-shell` in the shipped public
    // setup.mjs. Apply the same transform to the real source, load it, and assert the
    // discriminator STILL distinguishes public vs core — the exact false-green ARCH flagged.
    const src = readFileSync(SETUP_MJS, "utf8");
    // backlog.fix.dispatch-user-actor-not-from-project-env AC16: setup.mjs has no static import of a repository
    // module (dispatch.js is loaded at call time against root), so the rewritten copy loads unchanged from a temp dir.
    expect(src).not.toMatch(/^import\s[^\n]*["']\.{1,2}\//m);
    expect(src).not.toContain('"../packages/');
    const rewritten = src.split("routekit-shell-core").join("routekit-shell");
    const tmpMod = join(root, "setup-rewritten.mjs");
    writeFileSync(tmpMod, rewritten);
    const mod = await import(pathToFileURL(tmpMod).href);
    expect(mod.shouldDisablePush("git@github.com:ux287/routekit-shell.git")).toBe(true);
    expect(mod.shouldDisablePush("git@github.com:ux287/routekit-shell-core.git")).toBe(false);
    // AC16: the rewritten copy's call-time loader, given the repository root, returns both functions.
    const reader = await mod.loadDispatchActorReader(join(dirname(SETUP_MJS), ".."));
    expect(typeof reader?.userActorConfigPath).toBe("function");
    expect(typeof reader?.readUserActorConfig).toBe("function");
    expect(reader.userActorConfigPath({ XDG_CONFIG_HOME: userHome })).toBe(join(userHome, "routekit", "dispatch.json"));
  });
});

describe("runSetup — git posture (staging checkout + pull-only public origin)", () => {
  const KEY = async () => "sk-ant-TESTKEY";
  // AC14: the dispatch-actor prompt must never read real stdin under test.
  const NO_ACTOR = async () => null;

  it("PUBLIC mirror clone: disables push AND checks out staging", async () => {
    const calls = [];
    await runSetup({
      root, isTTY: true, promptKey: KEY, promptActor: NO_ACTOR, log: () => {},
      runner: (c, a) => calls.push([c, ...a]),
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell.git", staging: true, dirty: false }),
    });
    expect(calls).toContainEqual(["git", "remote", "set-url", "--push", "origin", "no_push"]);
    expect(calls).toContainEqual(["git", "checkout", "-B", "staging", "--track", "origin/staging"]);
  });

  it("private -core clone: does NOT disable push, but checks out staging", async () => {
    const calls = [];
    await runSetup({
      root, isTTY: true, promptKey: KEY, promptActor: NO_ACTOR, log: () => {},
      runner: (c, a) => calls.push([c, ...a]),
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", staging: true, dirty: false }),
    });
    expect(calls.some((c) => c[0] === "git" && c[1] === "remote")).toBe(false);
    expect(calls).toContainEqual(["git", "checkout", "-B", "staging", "--track", "origin/staging"]);
  });

  it("missing origin/staging: graceful — no checkout, no throw", async () => {
    const calls = [];
    const r = await runSetup({
      root, isTTY: true, promptKey: KEY, promptActor: NO_ACTOR, log: () => {},
      runner: (c, a) => calls.push([c, ...a]),
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", staging: false }),
    });
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c[0] === "git" && c[1] === "checkout")).toBe(false);
  });

  it("dirty tree: non-destructive — no checkout, logs stash guidance", async () => {
    const calls = [];
    const logs = [];
    await runSetup({
      root, isTTY: true, promptKey: KEY, promptActor: NO_ACTOR, log: (m) => logs.push(String(m)),
      runner: (c, a) => calls.push([c, ...a]),
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", staging: true, dirty: true }),
    });
    expect(calls.some((c) => c[0] === "git" && c[1] === "checkout")).toBe(false);
    expect(logs.join("\n")).toMatch(/stash/i);
  });

  it("closing guidance: reload, verify MCP, run preflight, then onboard", async () => {
    const logs = [];
    await runSetup({
      root, isTTY: true, promptKey: KEY, promptActor: NO_ACTOR, log: (m) => logs.push(String(m)),
      runner: () => {},
      gitCapture: mockGit({ staging: false }),
    });
    const out = logs.join("\n");
    expect(out).toContain("rks_preflight");
    expect(out).toContain("rks-onboard");
    expect(out).toMatch(/\/mcp/);
    expect(out).toMatch(/reload/i);
  });
});

describe("runSetup — no-TTY keyless path (in-process, no real subprocess)", () => {
  it("piped/no-TTY stdin with no key: creates .env, prints template + key-free guidance, resolves ok without hanging", async () => {
    const logs = [];
    const warns = [];
    // In-process equivalent of the old real-subprocess smoke test: a no-op runner stands in for
    // the child processes, so nothing is actually spawned and the no-TTY path cannot hang on a
    // real prompt or a real `rag embed`. Asserts the same "resolves ok / creates .env / prints
    // guidance" contract the subprocess test protected, without executing anything.
    const r = await runSetup({
      root,
      isTTY: false,
      runner: () => {},
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", staging: false }),
      log: (m) => logs.push(String(m)),
      warn: (m) => warns.push(String(m)),
    });
    expect(r.ok).toBe(true);
    expect(existsSync(join(root, ".env"))).toBe(true);
    // ensureEnv template message (setup.mjs:57) — pinned here, DISTINCT from the line-147 gate
    // guidance. It travels the `log` channel on template creation.
    expect(logs.join("\n")).toMatch(/set ANTHROPIC_API_KEY in \.env/);
    // Reworded line-147 gate guidance — key-free build / `npm run rag:embed`, on the `warn` channel.
    expect(warns.join("\n")).toMatch(/rag:embed/);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════
// backlog.fix.clean-machine-honesty — the advice must WORK on the clone you're standing in
// ══════════════════════════════════════════════════════════════════════════════════
//
// v0.27.2's health gate told a detached user to run:
//     git checkout -B staging --track origin/staging
// On a PUBLIC MIRROR clone that command FAILS outright — `fatal: 'origin/staging' is not a commit` —
// because the mirror publishes only origin/main and tags. `staging` is a -core branch and is not
// mirrored, so there is nothing to track.
//
// So the fix that DETECTED the problem prescribed a cure that fails in the exact environment it was
// most likely to run in: a fresh clone of the public mirror. That is worse than silence — the user
// follows the instructions, gets an error, and now distrusts both halves.
describe("landOnStagingCommand — mirror-aware remediation", () => {
  it("MIRROR (no origin/staging): does NOT tell you to --track a ref that does not exist", async () => {
    const { landOnStagingCommand } = await import("../../scripts/setup.mjs");
    const cmd = landOnStagingCommand({ hasRemoteStaging: false });
    expect(cmd).not.toContain("--track");
    expect(cmd).not.toContain("origin/staging");
    expect(cmd).toContain("git checkout -B staging");
  });

  // POSITIVE CONTROL. Without this, "no --track" is also satisfied by advice that says nothing at
  // all, or by an empty string — the test would pass while the guidance became useless.
  it("FULL CLONE (origin/staging exists): DOES track it", async () => {
    const { landOnStagingCommand } = await import("../../scripts/setup.mjs");
    const cmd = landOnStagingCommand({ hasRemoteStaging: true });
    expect(cmd).toBe("git checkout -B staging --track origin/staging");
  });

  it("both arms produce a runnable git command (not prose)", async () => {
    const { landOnStagingCommand } = await import("../../scripts/setup.mjs");
    // Collect-then-assert-once (no assertion inside the loop body): map both arms, then assert
    // none is non-runnable in a single expect.
    const nonRunnable = [true, false]
      .map((hasRemoteStaging) => landOnStagingCommand({ hasRemoteStaging }))
      .filter((cmd) => !/^git checkout -B staging/.test(cmd));
    expect(nonRunnable).toEqual([]);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════
// backlog.fix.setup-preserve-detached-head-pin — setup must not silently un-pin a tag
// ══════════════════════════════════════════════════════════════════════════════════
//
// runSetup()'s land-on-staging chain had exactly three guards — no origin/staging, dirty tree, else
// land. Detached HEAD was not one of them, so a clone deliberately pinned to a release tag (the
// state the README's own stability advice recommends) fell into the else and was silently converted
// to a staging branch checkout. Nothing in the output said a pin had been discarded; the log line
// read as success.
//
// checkCloneHealth() already detected this correctly — but it runs AFTER the block, so it could only
// report the damage. This is a HOIST of that detection into a guard, not a MOVE of it: the health
// gate must still report detachedHead:true afterward, which the last test here pins.
//
// Every assertion below inspects RECORDED INTENT through the injected runner/gitCapture. No test in
// this block spawns git.

const DETACHED_GUARD = /HEAD is detached \(at/;
const DIRTY_GUARD = /Uncommitted changes present/;

async function runWithGit(gitOpts = {}) {
  const calls = [];
  const warnings = [];
  const logs = [];
  const r = await runSetup({
    root,
    isTTY: false,
    runner: (cmd, args) => calls.push([cmd, ...args]),
    gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", ...gitOpts }),
    log: (m) => logs.push(String(m)),
    warn: (m) => warnings.push(String(m)),
  });
  const gitCalls = calls.filter((c) => c[0] === "git");
  return {
    r,
    calls,
    warnings,
    logs,
    landed: gitCalls.some((c) => c[1] === "checkout" && c[2] === "-B" && c[3] === "staging"),
    fetched: gitCalls.some((c) => c[1] === "fetch" && c[2] === "origin" && c[3] === "staging"),
    detachedWarning: warnings.find((w) => DETACHED_GUARD.test(w)),
  };
}

describe("runSetup — detached HEAD preserves the pin", () => {
  it("PRIMARY: detached + clean + origin/staging present records NO checkout -B staging", async () => {
    const { landed } = await runWithGit({ branch: "HEAD", dirty: false, staging: true });
    expect(landed).toBe(false);
  });

  it("skips the WHOLE block — no `git fetch origin staging` either, not just the checkout", async () => {
    const { fetched } = await runWithGit({ branch: "HEAD", dirty: false, staging: true });
    expect(fetched).toBe(false);
  });

  it("reads the VALUE not the exit status: a status-0 rev-parse returning \"HEAD\" is detached", async () => {
    // mockGit returns status 0 for rev-parse in BOTH cases. That success is exactly what made every
    // truthiness/status-based check read a detached clone as healthy, so a status-driven
    // implementation would land on staging here and fail this test.
    const detached = await runWithGit({ branch: "HEAD", dirty: false, staging: true });
    const onBranch = await runWithGit({ branch: "main", dirty: false, staging: true });
    expect(detached.landed).toBe(false);
    expect(onBranch.landed).toBe(true);
  });

  it("POSITIVE CONTROL: a normal branch still fetches then checks out, in that order", async () => {
    const { calls } = await runWithGit({ branch: "main", dirty: false, staging: true });
    const gitSeq = calls.filter((c) => c[0] === "git").map((c) => c.join(" "));
    expect(gitSeq).toEqual(["git fetch origin staging", "git checkout -B staging --track origin/staging"]);
  });

  it("names the pinned ref from `git describe --tags --always`", async () => {
    const { detachedWarning } = await runWithGit({ branch: "HEAD", described: "v0.4.2", staging: true });
    expect(detachedWarning).toBeTruthy();
    expect(detachedWarning).toContain("v0.4.2");
  });

  it("falls back to a non-empty descriptor when git describe returns nothing", async () => {
    const { detachedWarning } = await runWithGit({ branch: "HEAD", described: "", staging: true });
    expect(detachedWarning).toBeTruthy();
    expect(detachedWarning).not.toMatch(/\(at \)/);
    expect(detachedWarning).toContain("an unnamed commit");
  });

  it("says setup deliberately did not switch — matched on a durable phrase, not the whole message", async () => {
    const { detachedWarning } = await runWithGit({ branch: "HEAD", staging: true });
    expect(detachedWarning).toMatch(/deliberately did NOT switch/);
  });

  it("MIRROR-SAFE ADVICE (origin/staging present): advice equals landOnStagingCommand(true)", async () => {
    const { landOnStagingCommand } = await import("../../scripts/setup.mjs");
    const { detachedWarning } = await runWithGit({ branch: "HEAD", staging: true });
    // Compared against the helper's own return, never a hardcoded literal, so it cannot drift.
    expect(detachedWarning).toContain(landOnStagingCommand({ hasRemoteStaging: true }));
  });

  it("MIRROR-SAFE ADVICE (origin/staging absent): advice equals landOnStagingCommand(false), no --track", async () => {
    const { landOnStagingCommand } = await import("../../scripts/setup.mjs");
    const { detachedWarning } = await runWithGit({ branch: "HEAD", staging: false });
    expect(detachedWarning).toContain(landOnStagingCommand({ hasRemoteStaging: false }));
    expect(detachedWarning).not.toContain("--track");
    expect(detachedWarning).not.toContain("origin/staging");
  });

  it("MATRIX detached + dirty: no checkout, and exactly one guard message fires (detached wins)", async () => {
    const { landed, warnings } = await runWithGit({ branch: "HEAD", dirty: true, staging: true });
    expect(landed).toBe(false);
    expect(warnings.filter((w) => DETACHED_GUARD.test(w))).toHaveLength(1);
    expect(warnings.filter((w) => DIRTY_GUARD.test(w))).toHaveLength(0);
  });

  it("MATRIX detached + origin/staging absent, clean and dirty alike: never lands", async () => {
    const clean = await runWithGit({ branch: "HEAD", dirty: false, staging: false });
    const dirty = await runWithGit({ branch: "HEAD", dirty: true, staging: false });
    expect([clean.landed, dirty.landed]).toEqual([false, false]);
  });

  it("HOIST NOT MOVE: checkCloneHealth still runs after the block and still reports detachedHead", async () => {
    const { r } = await runWithGit({ branch: "HEAD", dirty: false, staging: true });
    expect(r.health.detachedHead).toBe(true);
  });

  it("runSetup's return shape is unchanged", async () => {
    const { r } = await runWithGit({ branch: "HEAD", staging: true });
    // backlog.feat.routekit-dispatch-headless AC14: dispatchActor is the one addition.
    expect(Object.keys(r).sort()).toEqual(["dispatchActor", "env", "health", "mcp", "ok", "projectId", "ranSpawns"]);
  });

  it("SINGLE IMPLEMENTATION: the literal HEAD comparison appears exactly once in scripts/setup.mjs", async () => {
    // Full-source count on a durable phrase — deliberately NOT a fixed-size src.slice() window,
    // which is how a previous structural test in this repo broke when the file shifted.
    const src = readFileSync(SETUP_MJS, "utf8");
    expect(src.match(/=== "HEAD"/g) || []).toHaveLength(1);
  });
});

describe("runSetup — pre-existing guards are untouched", () => {
  it("NEGATIVE CONTROL: dirty tree on a normal branch keeps its verbatim warning and never lands", async () => {
    const { landed, fetched, warnings } = await runWithGit({ branch: "main", dirty: true, staging: true });
    expect(landed).toBe(false);
    expect(fetched).toBe(false);
    const dirtyWarning = warnings.find((w) => DIRTY_GUARD.test(w));
    expect(dirtyWarning).toContain("Uncommitted changes present — setup did NOT switch you to the staging branch.");
    expect(dirtyWarning).toContain("git stash && ");
  });

  it("NO-REMOTE-STAGING guard preserved on a normal branch", async () => {
    const { landed, fetched, logs } = await runWithGit({ branch: "main", dirty: false, staging: false });
    expect(landed).toBe(false);
    expect(fetched).toBe(false);
    expect(logs.join("\n")).toContain("→ origin/staging not found — staying on the current branch.");
  });
});

// ══════════════════════════════════════════════════════════════════════════════════
// backlog.feat.setup-embed-untimed-runner — cold-clone `npm run setup` ETIMEDOUT + orphan fix
// ══════════════════════════════════════════════════════════════════════════════════
//
// On a COLD fresh clone the first `rag embed` (ONNX model download + LanceDB table + ~11888
// chunks from scratch) can exceed the fixed 10-min spawnSync cap. When the cap fired, spawnSync
// SIGTERM'd only its direct child (the `routekit` CLI) — not the process group — so the grandchild
// embedder orphaned to PID 1, kept running, and held the TTY, while setup threw a false ETIMEDOUT
// that aborted the post-embed finishing steps. Fix: untime the embed step so setup blocks until it
// truly completes (nothing to orphan); the fast steps keep the protective default cap.
describe("runSetup — embed step is untimed while fast steps keep the cap", () => {
  it("passes timeout:0 to the `rag embed` runner call; add-existing + rag init do NOT opt out of the cap", async () => {
    const calls = [];
    await runSetup({
      root,
      isTTY: true,
      // AC14: the dispatch-actor prompt must never read real stdin under test.
      promptActor: async () => null,
      promptKey: async () => "sk-ant-TESTKEY",
      runner: (cmd, args, opts = {}) => calls.push({ cmd, args, opts }),
      gitCapture: mockGit({ origin: "git@github.com:ux287/routekit-shell-core.git", staging: false }),
      log: () => {},
    });
    const embed = calls.find((c) => c.cmd === "routekit" && c.args[0] === "rag" && c.args[1] === "embed");
    const addExisting = calls.find((c) => c.cmd === "routekit" && c.args[0] === "project");
    const ragInit = calls.find((c) => c.cmd === "routekit" && c.args[0] === "rag" && c.args[1] === "init");
    expect(embed).toBeTruthy();
    // The load-bearing assertion: the embed is invoked untimed (0 → no cap in defaultRunner/spawnSync).
    expect(embed.opts.timeout).toBe(0);
    // The fast steps carry no timeout override, so they inherit defaultRunner's protective 600000 cap.
    expect(addExisting.opts.timeout).toBeUndefined();
    expect(ragInit.opts.timeout).toBeUndefined();
  });
});

describe("defaultRunner — per-call timeout forwarding to spawnSync", () => {
  it("defaults to 600000ms when no timeout is given, and forwards a provided timeout verbatim", () => {
    spawnSync.mockClear();

    // Omitted → the protective 10-min default is forwarded.
    defaultRunner("echo", ["hi"], { cwd: root });
    expect(spawnSync).toHaveBeenLastCalledWith(
      "echo",
      ["hi"],
      expect.objectContaining({ cwd: root, stdio: "inherit", timeout: 600000 }),
    );

    // Provided (0 = untimed, the embed case) → forwarded verbatim, NOT coerced back to the default.
    defaultRunner("routekit", ["rag", "embed", "p"], { cwd: root, timeout: 0 });
    expect(spawnSync).toHaveBeenLastCalledWith(
      "routekit",
      ["rag", "embed", "p"],
      expect.objectContaining({ timeout: 0 }),
    );

    // A non-zero custom timeout is also forwarded verbatim.
    defaultRunner("x", [], { cwd: root, timeout: 1234 });
    expect(spawnSync).toHaveBeenLastCalledWith("x", [], expect.objectContaining({ timeout: 1234 }));
  });
});

/**
 * backlog.fix.preflight-core-skills-not-distributed — the SECOND consumer.
 *
 * scripts/setup.mjs ships in the rks-public archive and runs BEFORE preflight on a clean clone.
 * It called findMissingSkills(root, manifest.skills) — ALL skills, not just distributable — so a
 * mirror clone was warned that whitepaper was MISSING, a no-op `git checkout` was attempted, and
 * the post-restore re-check at :364 (which re-derives independently) printed
 * "Restore incomplete — still missing: whitepaper." A fix touching only the first call site would
 * still print it.
 *
 * checkCloneHealth is exported with gitCapture/runner/log/warn all injected, so every assertion
 * below reads a captured emitted STRING and no subprocess is spawned.
 */
const HEALTH_NOT_PUBLISHED = [
  { skill: "whitepaper", requires: "packages/whitepaper", reason: "excluded with its renderer" },
];

function makeHealthRoot({ present = ["arch", "build"], companionPresent = false, notPublished = HEALTH_NOT_PUBLISHED } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rks-setup-health-"));
  mkdirSync(join(root, ".routekit"), { recursive: true });
  const manifest = { version: 1, skills: ["arch", "build", "whitepaper"], shellOnly: [] };
  if (notPublished !== null) manifest.notPublished = notPublished;
  writeFileSync(join(root, ".routekit", "skills-manifest.json"), JSON.stringify(manifest));
  for (const name of present) {
    mkdirSync(join(root, ".claude", "skills", name), { recursive: true });
    writeFileSync(join(root, ".claude", "skills", name, "SKILL.md"), `# ${name}\n`);
  }
  // checkCloneHealth resolves the shared reader against `root` at call time. A fixture lacking it
  // degrades silently and SKIPS the check — which would make every assertion below vacuous.
  const shared = join(root, "packages", "mcp-rks", "src", "shared");
  mkdirSync(shared, { recursive: true });
  writeFileSync(
    join(shared, "skills-manifest.mjs"),
    readFileSync(join(REPO_ROOT_FOR_HEALTH, "packages/mcp-rks/src/shared/skills-manifest.mjs"), "utf8"),
  );
  if (companionPresent) {
    mkdirSync(join(root, "packages", "whitepaper"), { recursive: true });
    writeFileSync(join(root, "packages", "whitepaper", "package.json"), "{}");
  }
  return root;
}

const REPO_ROOT_FOR_HEALTH = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

async function runHealth(root) {
  const logs = [];
  const warns = [];
  const ran = [];
  const health = await checkCloneHealth(root, {
    gitCapture: () => ({ stdout: "main\n" }),
    runner: (cmd, args) => { ran.push([cmd, ...args].join(" ")); return { status: 0 }; },
    log: (m) => logs.push(String(m)),
    warn: (m) => warns.push(String(m)),
    hasRemoteStaging: true,
  });
  return { health, logs, warns, ran, all: [...logs, ...warns].join("\n") };
}

describe("checkCloneHealth — a not-distributed skill is not a missing skill", () => {
  it("PUBLISHED TREE: no MISSING warning, no restore attempted, no terminal 'Restore incomplete'", async () => {
    const root = makeHealthRoot();
    const { health, all, ran, logs } = await runHealth(root);

    // Anti-vacuity: the check must actually have RUN, not degraded away.
    expect(all).not.toMatch(/skipping the core-skills check/);
    expect(logs.join("\n")).toMatch(/Core skills present/);

    expect(health.missingSkills).toEqual([]);
    expect(health.notDistributedSkills).toEqual(["whitepaper"]);
    expect(all).not.toMatch(/are MISSING from \.claude\/skills/);
    expect(all).not.toMatch(/Restore incomplete/);
    expect(all).not.toMatch(/git checkout/);
    // The no-op restore must never fire.
    expect(ran.filter((c) => c.includes("checkout"))).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it("NOT BLIND — full checkout with the companion package present: still warns and still restores", async () => {
    const root = makeHealthRoot({ companionPresent: true });
    const { health, all, ran } = await runHealth(root);
    expect(health.missingSkills).toEqual(["whitepaper"]);
    expect(all).toMatch(/are MISSING from \.claude\/skills/);
    expect(all).toMatch(/whitepaper/);
    expect(ran.some((c) => c.startsWith("git checkout HEAD -- .claude/skills"))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("NOT BLIND — an UNDECLARED absent skill warns in BOTH tree shapes", async () => {
    for (const companionPresent of [false, true]) {
      const root = makeHealthRoot({ present: ["arch"], companionPresent });
      const { health, all } = await runHealth(root);
      expect(health.missingSkills, `companionPresent=${companionPresent}`).toContain("build");
      expect(all).toMatch(/are MISSING from \.claude\/skills/);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("FAILS CLOSED — no notPublished declaration: whitepaper reads as genuinely missing", async () => {
    const root = makeHealthRoot({ notPublished: null });
    const { health, all } = await runHealth(root);
    expect(health.missingSkills).toEqual(["whitepaper"]);
    expect(all).toMatch(/are MISSING from \.claude\/skills/);
    rmSync(root, { recursive: true, force: true });
  });
});

// ══════════════════════════════════════════════════════════════════════════════════
// backlog.feat.routekit-dispatch-headless §5a — per-machine RKS_DISPATCH_USER_ACTOR
// ══════════════════════════════════════════════════════════════════════════════════
describe("ensureDispatchUserActor — AC10-AC12 (per-user config outside the repo; .env never written)", () => {
  const userEnv = () => ({ HOME: userHome, USERPROFILE: userHome, XDG_CONFIG_HOME: join(userHome, ".config") });
  const configFile = () => join(userHome, ".config", "routekit", "dispatch.json");
  const writeConfig = (obj) => {
    mkdirSync(dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), JSON.stringify(obj));
  };

  it("AC11: a valid userActor already in the per-user file is preserved and nothing is written, even when another actor is supplied", () => {
    writeConfig({ userActor: "vince" });
    const before = readFileSync(configFile(), "utf8");
    const r = ensureDispatchUserActor(root, { actor: "someone-else", env: userEnv(), reader: REAL_READER });
    expect(r).toEqual({ action: "preserved", actor: "vince" });
    expect(readFileSync(configFile(), "utf8")).toBe(before);
    expect(existsSync(join(root, ".env"))).toBe(false);
  });

  it("AC10: a valid actor is written to the per-user file with mode 0600, returns written, and leaves the project .env byte-for-byte unchanged", () => {
    const original = "ANTHROPIC_API_KEY=sk-ant-X\n# RKS_DISPATCH_USER_ACTOR=\n";
    writeFileSync(join(root, ".env"), original);
    // backlog.fix.setup-actor-dir-never-created-inside-repo: setup never creates the per-user config directory.
    mkdirSync(dirname(configFile()), { recursive: true });
    const r = ensureDispatchUserActor(root, { actor: "vince", env: userEnv(), reader: REAL_READER });
    expect(r).toEqual({ action: "written", actor: "vince" });
    expect(JSON.parse(readFileSync(configFile(), "utf8"))).toEqual({ userActor: "vince" });
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(configFile())).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(original);
  });

  it("AC10: an existing per-user file with no userActor is rewritten to mode 0600", () => {
    writeConfig({});
    chmodSync(configFile(), 0o644);
    const r = ensureDispatchUserActor(root, { actor: "vince", env: userEnv(), reader: REAL_READER });
    expect(r).toEqual({ action: "written", actor: "vince" });
    expect(JSON.parse(readFileSync(configFile(), "utf8"))).toEqual({ userActor: "vince" });
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
  });

  it("AC10: an existing routekit directory at mode 0755 ends at mode 0700, the file at 0600, and no temp file is left", () => {
    const dir = dirname(configFile());
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    const before = statSync(dir).mode & 0o777;
    const r = ensureDispatchUserActor(root, { actor: "vince", env: userEnv(), reader: REAL_READER });
    expect(before).toBe(0o755);
    expect(r).toEqual({ action: "written", actor: "vince" });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(configFile(), "utf8"))).toEqual({ userActor: "vince" });
    expect(readdirSync(dir)).toEqual(["dispatch.json"]);
  });

  it("AC11: an absent per-user file under a routekit directory symlinked into the project root returns invalid and creates no file under the root", () => {
    const linked = join(root, "linked");
    mkdirSync(linked, { recursive: true });
    const linkHome = join(userHome, "link");
    mkdirSync(linkHome, { recursive: true });
    symlinkSync(linked, join(linkHome, "routekit"), "dir");
    const logs = [];
    const r = ensureDispatchUserActor(root, { actor: "vince", env: { XDG_CONFIG_HOME: linkHome }, reader: REAL_READER, log: (m) => logs.push(String(m)) });
    expect(r).toEqual({ action: "invalid", actor: null });
    expect(readdirSync(linked)).toEqual([]);
    expect(logs.filter((m) => m.includes("outside the repository"))).toHaveLength(1);
  });

  it("AC11/AC12: an empty actor returns unset; a leftover .env line is reported as ignored once per call, without its value, and is not copied", () => {
    const original = "ANTHROPIC_API_KEY=\nRKS_DISPATCH_USER_ACTOR=leftover-owner-q7\n";
    writeFileSync(join(root, ".env"), original);
    const results = [];
    const logs = [];
    for (const actor of [null, "", undefined]) {
      results.push(ensureDispatchUserActor(root, { actor, env: userEnv(), reader: REAL_READER, log: (m) => logs.push(String(m)) }));
    }
    expect(results).toHaveLength(3);
    expect(results).toEqual(Array(3).fill({ action: "unset", actor: null }));
    expect(logs.filter((m) => m.includes("ignored"))).toHaveLength(3);
    expect(logs.join("\n")).not.toContain("leftover-owner-q7");
    expect(existsSync(configFile())).toBe(false);
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(original);
  });

  it("AC11: invalid inputs return invalid and write nothing; an env key returns preserved", () => {
    const outcomes = [];
    for (const actor of ["vince smith", "a;b", "x$y"]) {
      outcomes.push(ensureDispatchUserActor(root, { actor, env: userEnv(), reader: REAL_READER }));
    }
    outcomes.push(ensureDispatchUserActor(root, { actor: "vince", env: {}, reader: REAL_READER }));
    const insideFile = join(root, "cfg", "routekit", "dispatch.json");
    mkdirSync(dirname(insideFile), { recursive: true });
    writeFileSync(insideFile, "{}");
    outcomes.push(ensureDispatchUserActor(root, { actor: "vince", env: { XDG_CONFIG_HOME: join(root, "cfg") }, reader: REAL_READER }));
    expect(readFileSync(insideFile, "utf8")).toBe("{}");
    expect(existsSync(configFile())).toBe(false);
    writeConfig({ userActor: "bad;actor" });
    outcomes.push(ensureDispatchUserActor(root, { actor: "vince", env: userEnv(), reader: REAL_READER }));
    expect(outcomes).toHaveLength(6);
    expect(outcomes).toEqual(Array(6).fill({ action: "invalid", actor: null }));
    expect(JSON.parse(readFileSync(configFile(), "utf8"))).toEqual({ userActor: "bad;actor" });
    const fromEnv = ensureDispatchUserActor(root, { actor: "other", env: { ...userEnv(), RKS_DISPATCH_USER_ACTOR: "env-owner" }, reader: REAL_READER });
    expect(fromEnv).toEqual({ action: "preserved", actor: "env-owner" });
    expect(JSON.parse(readFileSync(configFile(), "utf8"))).toEqual({ userActor: "bad;actor" });
    expect(existsSync(join(root, ".env"))).toBe(false);
  });

  it("AC16: loadDispatchActorReader returns both functions for the repository root and null for an absent, incomplete or throwing module", async () => {
    const modulePath = (r) => join(r, "packages", "cli", "src", "cli", "dispatch.js");
    const fakeRoot = (body) => {
      const r = mkdtempSync(join(tmpdir(), "rks-setup-loader-"));
      mkdirSync(dirname(modulePath(r)), { recursive: true });
      writeFileSync(modulePath(r), body);
      return r;
    };
    const incompleteRoot = fakeRoot("export function userActorConfigPath() {\n  return null;\n}\n");
    const throwingRoot = fakeRoot('throw new Error("dispatch module failed to load");\n');
    try {
      const repoReader = await loadDispatchActorReader(join(dirname(SETUP_MJS), ".."));
      const results = [
        await loadDispatchActorReader(root),
        await loadDispatchActorReader(incompleteRoot),
        await loadDispatchActorReader(throwingRoot),
      ];
      expect(typeof repoReader?.userActorConfigPath).toBe("function");
      expect(typeof repoReader?.readUserActorConfig).toBe("function");
      expect(repoReader.userActorConfigPath({ XDG_CONFIG_HOME: userHome })).toBe(join(userHome, "routekit", "dispatch.json"));
      expect(existsSync(modulePath(root))).toBe(false);
      expect(results).toHaveLength(3);
      expect(results).toEqual([null, null, null]);
    } finally {
      rmSync(incompleteRoot, { recursive: true, force: true });
      rmSync(throwingRoot, { recursive: true, force: true });
    }
  });

  it("AC16: with no reader or a partial reader nothing is written and one line is logged, also when the env key or the per-user file names an actor", () => {
    const partial = { userActorConfigPath: REAL_READER.userActorConfigPath };
    const attempt = (opts) => {
      const logs = [];
      const result = ensureDispatchUserActor(root, { ...opts, log: (m) => logs.push(String(m)) });
      return [result, logs.length, logs.filter((m) => m.includes("Could not load the dispatch actor reader")).length];
    };
    const outcomes = [
      attempt({ actor: "vince", env: userEnv() }),
      attempt({ actor: "vince", env: userEnv(), reader: partial }),
      attempt({ actor: "vince", env: { ...userEnv(), RKS_DISPATCH_USER_ACTOR: "env-owner" } }),
    ];
    const createdBeforeSeed = existsSync(configFile());
    writeConfig({ userActor: "vince" });
    const before = readFileSync(configFile(), "utf8");
    outcomes.push(attempt({ actor: "other", env: userEnv() }));
    expect(createdBeforeSeed).toBe(false);
    expect(outcomes).toHaveLength(4);
    expect(outcomes).toEqual(Array(4).fill([{ action: "invalid", actor: null }, 1, 1]));
    expect(readFileSync(configFile(), "utf8")).toBe(before);
    expect(existsSync(join(root, ".env"))).toBe(false);
  });
});

describe("ensureDispatchUserActor — the per-user config directory is never created, and is chmodded only through a no-follow handle", () => {
  // backlog.fix.setup-actor-dir-never-created-inside-repo. scriptedReader calls onCall(n) at the n-th
  // readUserActorConfig call: "real" runs the real reader, "pass" returns no value without checking (a swap
  // right after a passing check), and "refuse" throws.
  const scriptedReader = (onCall = () => "real") => {
    const calls = [];
    const reader = {
      userActorConfigPath: REAL_READER.userActorConfigPath,
      readUserActorConfig: (args) => {
        calls.push(calls.length + 1);
        const mode = onCall(calls.length);
        if (mode === "refuse") throw new Error("refused by the test reader");
        if (mode === "pass") return { value: "", source: null };
        return REAL_READER.readUserActorConfig(args);
      },
    };
    return { calls, reader };
  };
  const isTmpName = (n) => n.startsWith(".dispatch.json.") && n.endsWith(".tmp");
  const modeOf = (p) => statSync(p).mode & 0o777;
  const existingDir = (name, mode = 0o755) => {
    const xdg = join(userHome, name);
    const dir = join(xdg, "routekit");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, mode);
    return { xdg, dir, file: join(dir, "dispatch.json") };
  };
  const run = (xdg, reader = REAL_READER) => {
    const logs = [];
    const result = ensureDispatchUserActor(root, { actor: "vince", env: { XDG_CONFIG_HOME: xdg }, reader, log: (m) => logs.push(String(m)) });
    return { result, logs };
  };
  const INVALID = { action: "invalid", actor: null };

  it("AC1: a missing per-user config directory outside the repository is refused, nothing is created, and the exact mkdir command is logged once", () => {
    const nestedXdg = join(userHome, "fresh", "nested");
    const nestedDir = join(nestedXdg, "routekit");
    const { calls, reader } = scriptedReader();
    const nested = run(nestedXdg, reader);
    const onlyXdg = join(userHome, "only-xdg");
    mkdirSync(onlyXdg);
    const shallow = run(onlyXdg);
    const quoteXdg = join(userHome, "it's");
    mkdirSync(quoteXdg);
    const withQuote = run(quoteXdg);
    const quotedDir = "'" + join(userHome, "it") + "'\\''" + join("s", "routekit") + "'";
    expect(nested.result).toEqual(INVALID);
    expect(nested.result).not.toHaveProperty("leftoverPath");
    expect(calls).toHaveLength(1);
    expect(existsSync(join(userHome, "fresh"))).toBe(false);
    expect(nested.logs.filter((m) => m.includes(`mkdir -p -m 700 '${nestedDir}'`) && m.includes("never creates it"))).toHaveLength(1);
    expect(shallow.result).toEqual(INVALID);
    expect(readdirSync(onlyXdg)).toEqual([]);
    expect(shallow.logs.filter((m) => m.includes(`mkdir -p -m 700 '${join(onlyXdg, "routekit")}'`))).toHaveLength(1);
    expect(withQuote.result).toEqual(INVALID);
    expect(readdirSync(quoteXdg)).toEqual([]);
    expect(withQuote.logs.filter((m) => m.includes(`mkdir -p -m 700 ${quotedDir}`))).toHaveLength(1);
  });

  it("AC1: a missing per-user config directory inside the repository, lexically or through a symlinked ancestor, is refused and nothing is created inside the repository", () => {
    const lexicalXdg = join(root, "cfg-missing");
    const lexical = run(lexicalXdg);
    const linkedParent = join(root, "linked-parent");
    mkdirSync(linkedParent);
    const linkHome = join(userHome, "link-home");
    mkdirSync(linkHome);
    symlinkSync(linkedParent, join(linkHome, "x"), "dir");
    const viaLink = run(join(linkHome, "x", "deep"));
    expect(lexical.result).toEqual(INVALID);
    expect(existsSync(lexicalXdg)).toBe(false);
    expect(viaLink.result).toEqual(INVALID);
    expect(readdirSync(linkedParent)).toEqual([]);
  });

  it("AC2: a symlink at the per-user config directory, live or dangling, is refused without being followed, chmodded or created", () => {
    const target = join(userHome, "real-target");
    mkdirSync(target);
    chmodSync(target, 0o755);
    const liveXdg = join(userHome, "live");
    mkdirSync(liveXdg);
    symlinkSync(target, join(liveXdg, "routekit"), "dir");
    const live = run(liveXdg);
    const danglingXdg = join(userHome, "dangling");
    mkdirSync(danglingXdg);
    const nowhere = join(root, "nowhere");
    symlinkSync(nowhere, join(danglingXdg, "routekit"), "dir");
    const dangling = run(danglingXdg);
    expect(live.result).toEqual(INVALID);
    expect(modeOf(target)).toBe(0o755);
    expect(readdirSync(target)).toEqual([]);
    expect(live.logs.filter((m) => m.includes("without following a symlink"))).toHaveLength(1);
    expect(dangling.result).toEqual(INVALID);
    expect(existsSync(nowhere)).toBe(false);
    expect(dangling.logs.filter((m) => m.includes("without following a symlink"))).toHaveLength(1);
  });

  it("AC3: a swap of the opened directory before the chmod, to a symlink into the repository or to another directory, is refused and changes no directory's mode", () => {
    const a = existingDir("swap-a");
    const inRepo = join(root, "inrepo");
    mkdirSync(inRepo);
    chmodSync(inRepo, 0o755);
    const movedA = join(userHome, "swap-a-moved");
    const { reader: toRepo } = scriptedReader((n) => {
      if (n !== 2) return "real";
      renameSync(a.dir, movedA);
      symlinkSync(inRepo, a.dir, "dir");
      return "pass";
    });
    const repoSwap = run(a.xdg, toRepo);
    const b = existingDir("swap-b");
    const movedB = join(userHome, "swap-b-moved");
    const { reader: toOther } = scriptedReader((n) => {
      if (n !== 2) return "real";
      renameSync(b.dir, movedB);
      mkdirSync(b.dir);
      chmodSync(b.dir, 0o755);
      return "real";
    });
    const otherSwap = run(b.xdg, toOther);
    expect(repoSwap.result).toEqual(INVALID);
    expect(repoSwap.result).not.toHaveProperty("leftoverPath");
    expect([modeOf(inRepo), modeOf(movedA)]).toEqual([0o755, 0o755]);
    expect([readdirSync(inRepo), readdirSync(movedA)]).toEqual([[], []]);
    expect(otherSwap.result).toEqual(INVALID);
    expect(otherSwap.result).not.toHaveProperty("leftoverPath");
    expect([modeOf(b.dir), modeOf(movedB)]).toEqual([0o755, 0o755]);
    expect([readdirSync(b.dir), readdirSync(movedB)]).toEqual([[], []]);
  });

  it("AC2: when fs.constants lacks O_NOFOLLOW or O_DIRECTORY nothing is opened, chmodded or written and one line is logged", async () => {
    // node:fs is mocked for one fresh import of setup.mjs with the constant removed, then restored.
    // The mock is not vacuous: without it the same call writes dispatch.json and returns written.
    const outcomes = [];
    for (const missing of ["O_NOFOLLOW", "O_DIRECTORY"]) {
      const d = existingDir(`no-${missing}`);
      vi.resetModules();
      vi.doMock("node:fs", async (importOriginal) => {
        const actual = await importOriginal();
        const constants = { ...actual.constants };
        delete constants[missing];
        return { ...actual, constants, default: { ...actual.default, constants } };
      });
      try {
        const mocked = await import("../../scripts/setup.mjs");
        const logs = [];
        const result = mocked.ensureDispatchUserActor(root, { actor: "vince", env: { XDG_CONFIG_HOME: d.xdg }, reader: REAL_READER, log: (m) => logs.push(String(m)) });
        outcomes.push([missing, result, modeOf(d.dir), readdirSync(d.dir), logs.filter((m) => m.includes("cannot open") && m.includes("without following a symlink")).length]);
      } finally {
        vi.doUnmock("node:fs");
        vi.resetModules();
      }
    }
    expect(outcomes).toEqual([
      ["O_NOFOLLOW", INVALID, 0o755, [], 1],
      ["O_DIRECTORY", INVALID, 0o755, [], 1],
    ]);
  });

  it("AC3/AC6: scripts/setup.mjs calls neither mkdirSync nor a path-based chmodSync, chmods through the no-follow handle, and states the residual window", () => {
    const src = readFileSync(SETUP_MJS, "utf8");
    expect(src).not.toMatch(/\bmkdirSync\b/);
    expect(src).not.toMatch(/\bchmodSync\b/);
    expect(src).toContain("fchmodSync(dirFd, 0o700)");
    expect(src).toContain("openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)");
    expect(src).toContain("Node has no openat or renameat");
    expect(src).toContain("detected, not prevented");
  });

  it("AC4: with an existing directory at mode 0755 the location is checked four times, the mode stays 0755 until the handle chmod, and dispatch.json ends at 0600 holding the actor", () => {
    const { xdg, dir, file } = existingDir("order");
    const seen = [];
    const { reader } = scriptedReader(() => {
      seen.push([modeOf(dir), readdirSync(dir).map((n) => (isTmpName(n) ? "<tmp>" : n))]);
      return "real";
    });
    const { result } = run(xdg, reader);
    expect(result).toEqual({ action: "written", actor: "vince" });
    expect(seen).toEqual([
      [0o755, []],
      [0o755, []],
      [0o700, ["<tmp>"]],
      [0o700, ["dispatch.json"]],
    ]);
    expect(modeOf(file)).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ userActor: "vince" });
    expect(readdirSync(dir)).toEqual(["dispatch.json"]);
  });

  it("AC5: a refusal before the rename removes the temp file only while its path still names it, and otherwise logs the path it was created as", () => {
    const plain = existingDir("refuse-plain");
    const { reader: refuseAt3 } = scriptedReader((n) => (n === 3 ? "refuse" : "real"));
    const refused = run(plain.xdg, refuseAt3);
    const swapped = existingDir("refuse-swap");
    const moved = join(userHome, "refuse-swap-moved");
    const { reader: swapAt3 } = scriptedReader((n) => {
      if (n !== 3) return "real";
      renameSync(swapped.dir, moved);
      mkdirSync(swapped.dir);
      return "pass";
    });
    const left = run(swapped.xdg, swapAt3);
    const leftover = readdirSync(moved);
    expect(refused.result).toEqual(INVALID);
    expect(refused.result).not.toHaveProperty("leftoverPath");
    expect(readdirSync(plain.dir)).toEqual([]);
    expect(refused.logs.filter((m) => m.includes("temp file setup created as"))).toHaveLength(0);
    expect(left.result).toEqual({ ...INVALID, leftoverPath: join(swapped.dir, leftover[0]) });
    expect(readdirSync(swapped.dir)).toEqual([]);
    expect(leftover).toHaveLength(1);
    expect(isTmpName(leftover[0])).toBe(true);
    expect(left.logs.filter((m) => m.includes(`temp file setup created as ${join(swapped.dir, leftover[0])}`) && m.includes("remove it by hand"))).toHaveLength(1);
    expect(left.logs.filter((m) => m.includes("dispatch user actor not written"))).toHaveLength(1);
  });

  it("AC5: a check that refuses after the rename returns invalid and logs configPath as the place to check", () => {
    const d = existingDir("after-rename");
    const moved = join(userHome, "after-rename-moved");
    const { reader } = scriptedReader((n) => {
      if (n !== 4) return "real";
      renameSync(d.dir, moved);
      mkdirSync(d.dir);
      return "pass";
    });
    const { result, logs } = run(d.xdg, reader);
    expect(result).toEqual({ ...INVALID, leftoverPath: d.file });
    expect(readdirSync(moved)).toEqual(["dispatch.json"]);
    expect(readdirSync(d.dir)).toEqual([]);
    expect(logs.filter((m) => m.includes(`renamed to ${d.file}`) && m.includes("check after the rename"))).toHaveLength(1);
  });

  it("AC5: when closeSync throws for the temp file's descriptor the call returns invalid, that descriptor is closed exactly once, and the temp file is removed", async () => {
    // ARCH version 2 round 1, item 1. node:fs is mocked for one fresh import of setup.mjs: closeSync really
    // closes the temp descriptor (Linux releases it even when close reports an error) and then throws, so a
    // second close of that number would be a double close. The mock is removed in the finally block.
    const d = existingDir("close-throws");
    const tmpFds = [];
    const closes = [];
    let outcome = null;
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal();
      const openSync = (p, ...rest) => {
        const fd = actual.openSync(p, ...rest);
        if (String(p).endsWith(".tmp")) tmpFds.push(fd);
        return fd;
      };
      const closeSync = (fd) => {
        closes.push(fd);
        actual.closeSync(fd);
        if (tmpFds.includes(fd)) throw Object.assign(new Error("close failed (test)"), { code: "EIO" });
      };
      return { ...actual, openSync, closeSync, default: { ...actual.default, openSync, closeSync } };
    });
    try {
      const mocked = await import("../../scripts/setup.mjs");
      const logs = [];
      const result = mocked.ensureDispatchUserActor(root, { actor: "vince", env: { XDG_CONFIG_HOME: d.xdg }, reader: REAL_READER, log: (m) => logs.push(String(m)) });
      outcome = { result, logs };
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
    expect(tmpFds).toHaveLength(1);
    expect(outcome.result).toEqual(INVALID);
    expect(outcome.result).not.toHaveProperty("leftoverPath");
    expect(closes.filter((fd) => fd === tmpFds[0])).toHaveLength(1);
    expect(readdirSync(d.dir)).toEqual([]);
    expect(outcome.logs.filter((m) => m.includes("close failed (test)") && m.includes("dispatch user actor not written"))).toHaveLength(1);
  });

  it("AC5: when the temp file is still setup's own but its unlink fails, the call returns leftoverPath and logs the path once", async () => {
    // ARCH version 2 round 1, item 10. node:fs is mocked for one fresh import of setup.mjs: unlinkSync throws
    // EACCES for the temp path and removes nothing, so this branch runs for every uid (no skip; a chmod-based
    // version would have to skip as root). The reader refuses at call 3, after the temp file is created and
    // still names its inode. The mock is removed in the finally block.
    const d = existingDir("unlink-fails");
    const unlinks = [];
    const { reader } = scriptedReader((n) => (n === 3 ? "refuse" : "real"));
    let outcome = null;
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal();
      const unlinkSync = (p) => {
        unlinks.push(String(p));
        if (String(p).endsWith(".tmp")) throw Object.assign(new Error("unlink failed (test)"), { code: "EACCES" });
        return actual.unlinkSync(p);
      };
      return { ...actual, unlinkSync, default: { ...actual.default, unlinkSync } };
    });
    try {
      const mocked = await import("../../scripts/setup.mjs");
      const logs = [];
      const result = mocked.ensureDispatchUserActor(root, { actor: "vince", env: { XDG_CONFIG_HOME: d.xdg }, reader, log: (m) => logs.push(String(m)) });
      outcome = { result, logs };
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
    const left = readdirSync(d.dir);
    expect(left).toHaveLength(1);
    expect(isTmpName(left[0])).toBe(true);
    expect(unlinks).toEqual([join(d.dir, left[0])]);
    expect(outcome.result).toEqual({ ...INVALID, leftoverPath: join(d.dir, left[0]) });
    expect(outcome.logs.filter((m) => m.includes(`temp file setup created as ${join(d.dir, left[0])}`) && m.includes("remove it by hand"))).toHaveLength(1);
  });

  it("AC7: runSetup returns dispatchActor with leftoverPath and repeats the path in one warning, just before Setup complete, when a file setup wrote was left behind", async () => {
    const xdg = join(userHome, ".config");
    const dir = join(xdg, "routekit");
    const file = join(dir, "dispatch.json");
    mkdirSync(dir, { recursive: true });
    const moved = join(userHome, "runsetup-leftover-moved");
    // Call 1 is runSetup's hasDispatchUserActor; calls 2-5 are ensureDispatchUserActor's four checks, and
    // call 5 is the check after the rename.
    const { reader } = scriptedReader((n) => {
      if (n !== 5) return "real";
      renameSync(dir, moved);
      mkdirSync(dir);
      return "pass";
    });
    // log and warn share one ordered record, so the warning's place relative to Setup complete is observable.
    const events = [];
    const r = await runSetup({
      root,
      promptKey: async () => null,
      promptActor: async () => "vince",
      runner: () => {},
      gitCapture: mockGit({ staging: false }),
      log: (m) => events.push(["log", String(m)]),
      warn: (m) => events.push(["warn", String(m)]),
      isTTY: true,
      userEnv: { HOME: userHome, USERPROFILE: userHome, XDG_CONFIG_HOME: xdg },
      loadDispatchReader: async () => reader,
    });
    const logs = events.filter(([kind]) => kind === "log").map(([, m]) => m);
    const warns = events.filter(([kind]) => kind === "warn").map(([, m]) => m);
    const leftoverWarnAt = events.findIndex(([kind, m]) => kind === "warn" && m.includes(file) && m.includes("remove it by hand"));
    const completeAt = events.findIndex(([kind, m]) => kind === "log" && m.includes("Setup complete"));
    expect(r.dispatchActor).toEqual({ ...INVALID, leftoverPath: file });
    expect(readdirSync(moved)).toEqual(["dispatch.json"]);
    expect(warns.filter((m) => m.includes(file) && m.includes("remove it by hand"))).toHaveLength(1);
    expect(logs.filter((m) => m.includes(`renamed to ${file}`))).toHaveLength(1);
    expect(leftoverWarnAt).toBeGreaterThan(-1);
    expect(completeAt).toBe(leftoverWarnAt + 1);
  });

  it("AC7: runSetup with a missing per-user config directory returns dispatchActor invalid, logs the mkdir command, and creates no directory", async () => {
    const logs = [];
    const warns = [];
    const r = await runSetup({
      root,
      promptKey: async () => null,
      promptActor: async () => "vince",
      runner: () => {},
      gitCapture: mockGit({ staging: false }),
      log: (m) => logs.push(String(m)),
      warn: (m) => warns.push(String(m)),
      isTTY: true,
      userEnv: { HOME: userHome, USERPROFILE: userHome, XDG_CONFIG_HOME: join(userHome, ".config") },
      loadDispatchReader: async () => REAL_READER,
    });
    expect(r.dispatchActor).toEqual(INVALID);
    expect(r.dispatchActor).not.toHaveProperty("leftoverPath");
    expect(logs.filter((m) => m.includes(`mkdir -p -m 700 '${join(userHome, ".config", "routekit")}'`))).toHaveLength(1);
    expect(existsSync(join(userHome, ".config"))).toBe(false);
    // No leftoverPath, so runSetup adds no leftover warning.
    expect(warns.filter((m) => m.includes("remove it by hand") || m.includes("left a dispatch user actor file"))).toEqual([]);
  });

  it("AC8: routekit dispatch's usage and its dispatch.userActor refusal say setup writes the file once the directory exists and never creates it", () => {
    const usage = dispatchModule.DISPATCH_USAGE.split(/\s+/).join(" ");
    const refusal = dispatchModule.validateDispatchConfig({ userActor: "x" }).message;
    expect(usage).toContain("npm run setup writes it once that directory exists and never creates the directory");
    expect(refusal).toContain("npm run setup writes the file once that directory exists; it never creates the directory");
  });
});

describe("runSetup — AC14 dispatch-actor prompt", () => {
  const base = () => ({
    root,
    promptKey: async () => null,
    runner: () => {},
    gitCapture: mockGit({ staging: false }),
    log: () => {},
    warn: () => {},
    userEnv: { HOME: userHome, USERPROFILE: userHome, XDG_CONFIG_HOME: join(userHome, ".config") },
    // AC16: the temp root has no packages/cli/src/cli/dispatch.js, so the default loader returns null.
    loadDispatchReader: async () => REAL_READER,
  });

  it("AC13: isTTY true + no actor in userEnv or the per-user file: promptActor is called exactly once and its actor is written to the per-user file, not .env", async () => {
    const original = "ANTHROPIC_API_KEY=sk-ant-EXISTING\n";
    writeFileSync(join(root, ".env"), original);
    // backlog.fix.setup-actor-dir-never-created-inside-repo: setup never creates the per-user config directory.
    mkdirSync(join(userHome, ".config", "routekit"), { recursive: true });
    let calls = 0;
    const r = await runSetup({ ...base(), isTTY: true, promptActor: async () => { calls += 1; return "vince"; } });
    expect(calls).toBe(1);
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(join(userHome, ".config", "routekit", "dispatch.json"), "utf8"))).toEqual({ userActor: "vince" });
    expect(r.dispatchActor).toEqual({ action: "written", actor: "vince" });
  });

  it("AC13: isTTY true + the per-user file under userEnv already holds a userActor: promptActor is never called", async () => {
    const file = join(userHome, ".config", "routekit", "dispatch.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ userActor: "vince" }));
    let calls = 0;
    const r = await runSetup({ ...base(), isTTY: true, promptActor: async () => { calls += 1; return "other"; } });
    expect(calls).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ userActor: "vince" });
    expect(r.dispatchActor).toEqual({ action: "preserved", actor: "vince" });
  });

  it("AC13: isTTY true + only the project .env names the actor: promptActor is still called once", async () => {
    writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-EXISTING\nRKS_DISPATCH_USER_ACTOR=vince\n");
    let calls = 0;
    const r = await runSetup({ ...base(), isTTY: true, promptActor: async () => { calls += 1; return null; } });
    expect(calls).toBe(1);
    expect(r.dispatchActor).toEqual({ action: "unset", actor: null });
  });

  it("isTTY false: promptActor is never called, the actor stays unset, and no per-user file is written", async () => {
    let calls = 0;
    const r = await runSetup({ ...base(), isTTY: false, promptActor: async () => { calls += 1; return "vince"; } });
    expect(calls).toBe(0);
    expect(r.dispatchActor).toEqual({ action: "unset", actor: null });
    expect(existsSync(join(userHome, ".config", "routekit", "dispatch.json"))).toBe(false);
    expect(readFileSync(join(root, ".env"), "utf8")).not.toMatch(/^RKS_DISPATCH_USER_ACTOR=/m);
  });

  it("returns dispatchActor equal to the ensureDispatchUserActor result (skipped prompt → unset)", async () => {
    const r = await runSetup({ ...base(), isTTY: true, promptActor: async () => null });
    expect(r.dispatchActor).toEqual({ action: "unset", actor: null });
  });

  it("AC13: runSetup passes userEnv to ensureDispatchUserActor", async () => {
    let calls = 0;
    const viaKey = await runSetup({
      ...base(),
      userEnv: { ...base().userEnv, RKS_DISPATCH_USER_ACTOR: "env-owner" },
      isTTY: true,
      promptActor: async () => { calls += 1; return "other"; },
    });
    expect(calls).toBe(0);
    expect(viaKey.dispatchActor).toEqual({ action: "preserved", actor: "env-owner" });
    const otherHome = mkdtempSync(join(tmpdir(), "rks-setup-userenv-"));
    try {
      mkdirSync(join(otherHome, "routekit"));
      const r = await runSetup({ ...base(), userEnv: { XDG_CONFIG_HOME: otherHome }, isTTY: true, promptActor: async () => "vince" });
      expect(r.dispatchActor).toEqual({ action: "written", actor: "vince" });
      expect(JSON.parse(readFileSync(join(otherHome, "routekit", "dispatch.json"), "utf8"))).toEqual({ userActor: "vince" });
      expect(existsSync(join(userHome, ".config", "routekit", "dispatch.json"))).toBe(false);
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
    }
  });

  it("AC16: a loader that returns null or throws fails closed: the actor counts as not set, nothing is written, and dispatchActor is invalid", async () => {
    const file = join(userHome, ".config", "routekit", "dispatch.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ userActor: "vince" }));
    const before = readFileSync(file, "utf8");
    const loaders = [async () => null, async () => { throw new Error("dispatch reader load failed"); }];
    const outcomes = [];
    for (const loadDispatchReader of loaders) {
      let calls = 0;
      const r = await runSetup({ ...base(), loadDispatchReader, isTTY: true, promptActor: async () => { calls += 1; return "other"; } });
      outcomes.push([calls, r.dispatchActor]);
    }
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual([
      [1, { action: "invalid", actor: null }],
      [1, { action: "invalid", actor: null }],
    ]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("AC16: the default loader against a temp root without packages/cli/src/cli/dispatch.js fails closed", async () => {
    let calls = 0;
    const r = await runSetup({ ...base(), loadDispatchReader: undefined, isTTY: true, promptActor: async () => { calls += 1; return "vince"; } });
    expect(existsSync(join(root, "packages", "cli", "src", "cli", "dispatch.js"))).toBe(false);
    expect(calls).toBe(1);
    expect(r.dispatchActor).toEqual({ action: "invalid", actor: null });
    expect(existsSync(join(userHome, ".config", "routekit", "dispatch.json"))).toBe(false);
  });
});

describe("ensureDispatchUserActor — the actor value is never logged", () => {
  // backlog.fix.setup-actor-value-not-logged. Every actor below carries SENTINEL; no log line may contain it.
  const SENTINEL = "sntlq7vx";
  const userEnv = () => ({ HOME: userHome, USERPROFILE: userHome, XDG_CONFIG_HOME: join(userHome, ".config") });
  const configFile = () => join(userHome, ".config", "routekit", "dispatch.json");
  const writeConfig = (obj) => {
    mkdirSync(dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), JSON.stringify(obj));
  };
  const run = (opts) => {
    const logs = [];
    const result = ensureDispatchUserActor(root, { reader: REAL_READER, ...opts, log: (m) => logs.push(String(m)) });
    return { result, logs };
  };
  const runAllPaths = () => {
    const env = run({ actor: "other", env: { ...userEnv(), RKS_DISPATCH_USER_ACTOR: `env-${SENTINEL}` } });
    writeConfig({ userActor: `stored-${SENTINEL}` });
    const stored = run({ actor: `supplied-${SENTINEL}`, env: userEnv() });
    writeConfig({ userActor: `bad;${SENTINEL}` });
    const invalidStored = run({ actor: `supplied-${SENTINEL}`, env: userEnv() });
    writeFileSync(configFile(), `{"userActor": ${SENTINEL}}`);
    const malformed = run({ actor: `supplied-${SENTINEL}`, env: userEnv() });
    rmSync(configFile());
    const invalidSupplied = run({ actor: `bad;${SENTINEL}`, env: userEnv() });
    const written = run({ actor: `written-${SENTINEL}`, env: userEnv() });
    rmSync(configFile());
    const none = run({ actor: null, env: userEnv() });
    const insideRepo = run({ actor: `inside-${SENTINEL}`, env: { XDG_CONFIG_HOME: join(root, "cfg") } });
    const noReader = run({ actor: `noreader-${SENTINEL}`, env: { ...userEnv(), RKS_DISPATCH_USER_ACTOR: `env-${SENTINEL}` }, reader: null });
    return { env, stored, invalidStored, malformed, invalidSupplied, written, none, insideRepo, noReader };
  };

  it("AC1: on every path no log line contains the actor value", () => {
    const paths = runAllPaths();
    const all = Object.values(paths);
    expect(all).toHaveLength(9);
    expect(Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, p.result.action]))).toEqual({
      env: "preserved",
      stored: "preserved",
      invalidStored: "invalid",
      malformed: "invalid",
      invalidSupplied: "invalid",
      written: "written",
      none: "unset",
      insideRepo: "invalid",
      noReader: "invalid",
    });
    expect(all.map((p) => p.logs.length > 0)).toEqual(Array(9).fill(true));
    expect(all.flatMap((p) => p.logs).filter((m) => m.includes(SENTINEL))).toEqual([]);
    expect(existsSync(join(root, ".env"))).toBe(false);
  });

  it("AC2: the log lines still name the source and the config path", () => {
    const { env, stored, malformed, invalidSupplied, written } = runAllPaths();
    const has = (logs, ...parts) => logs.some((m) => parts.every((part) => m.includes(part)));
    expect(has(env.logs, "RKS_DISPATCH_USER_ACTOR", "shell environment")).toBe(true);
    expect(has(stored.logs, "already set in", configFile())).toBe(true);
    expect(has(written.logs, "Set dispatch user actor", configFile(), "outside the repository")).toBe(true);
    expect(has(invalidSupplied.logs, "not a valid dispatch actor")).toBe(true);
    expect(has(malformed.logs, "is not valid JSON", configFile())).toBe(true);
  });

  it("AC3: the return values are unchanged", () => {
    const { env, stored, invalidSupplied, written } = runAllPaths();
    expect(env.result).toEqual({ action: "preserved", actor: `env-${SENTINEL}` });
    expect(stored.result).toEqual({ action: "preserved", actor: `stored-${SENTINEL}` });
    expect(invalidSupplied.result).toEqual({ action: "invalid", actor: null });
    expect(written.result).toEqual({ action: "written", actor: `written-${SENTINEL}` });
  });

  it("AC4: readUserActorConfig and resolveUserActor never put dispatch.json content in a refusal message", () => {
    mkdirSync(dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), `{"userActor": ${SENTINEL}}`);
    const thrown = (fn) => {
      try {
        fn();
      } catch (e) {
        return e;
      }
      return null;
    };
    // Positive control: on this Node, JSON.parse's own message for the same text quotes the input, so the
    // sentinel checks below (and AC1's malformed path) cannot pass vacuously.
    expect(String(thrown(() => JSON.parse(`{"userActor": ${SENTINEL}}`))?.message)).toContain(SENTINEL);
    const errors = [
      thrown(() => dispatchModule.readUserActorConfig({ projectRoot: root, env: userEnv() })),
      thrown(() => dispatchModule.resolveUserActor({ projectRoot: root, env: userEnv() })),
    ];
    expect(errors.map((e) => e?.reason ?? null)).toEqual(["invalid_dispatch_config", "invalid_dispatch_config"]);
    expect(
      errors.map((e) => {
        const message = String(e?.message);
        return [message.includes("is not valid JSON"), message.includes(configFile()), message.includes(SENTINEL)];
      }),
    ).toEqual([
      [true, true, false],
      [true, true, false],
    ]);
  });

  it("AC6: a read failure is refused with an errno code or read error, never the error's message", () => {
    const thrown = (fn) => {
      try {
        fn();
      } catch (e) {
        return e;
      }
      return null;
    };
    const refusals = () =>
      [
        thrown(() => dispatchModule.readUserActorConfig({ projectRoot: root, env: userEnv() })),
        thrown(() => dispatchModule.resolveUserActor({ projectRoot: root, env: userEnv() })),
      ].map((e) => {
        const message = String(e?.message);
        const detail = /could not be read \(([^)]*)\)/.exec(message);
        return [e?.reason ?? null, message.includes(configFile()), detail ? detail[1] : null, message.includes(SENTINEL)];
      });
    const realRead = nodeFs.readFileSync;
    const withReadError = (err) => {
      // Throws only for the temp config path; every other read goes to the original.
      const spy = vi.spyOn(nodeFs, "readFileSync").mockImplementation((p, ...rest) => {
        if (String(p) === configFile()) throw err;
        return realRead.call(nodeFs, p, ...rest);
      });
      try {
        return refusals();
      } finally {
        spy.mockRestore();
      }
    };
    // A directory at the config path: a real read failure whose errno code is EISDIR.
    mkdirSync(configFile(), { recursive: true });
    const isDir = refusals();
    rmSync(configFile(), { recursive: true, force: true });
    // Injected read failures: no code, and a code that is not an E-code. Both carry SENTINEL.
    const noCode = withReadError(new Error(`read failed for ${SENTINEL}`));
    const badCode = withReadError(Object.assign(new Error(`read failed for ${SENTINEL}`), { code: `E${SENTINEL}` }));
    expect(isDir).toEqual([
      ["invalid_dispatch_config", true, "EISDIR", false],
      ["invalid_dispatch_config", true, "EISDIR", false],
    ]);
    expect(noCode).toEqual([
      ["invalid_dispatch_config", true, "read error", false],
      ["invalid_dispatch_config", true, "read error", false],
    ]);
    expect(badCode).toEqual([
      ["invalid_dispatch_config", true, "read error", false],
      ["invalid_dispatch_config", true, "read error", false],
    ]);
    // The file absent: no actor and no refusal.
    expect(existsSync(configFile())).toBe(false);
    expect(dispatchModule.readUserActorConfig({ projectRoot: root, env: userEnv() })).toEqual({ value: "", source: configFile() });
    expect(dispatchModule.resolveUserActor({ projectRoot: root, env: userEnv() })).toBeNull();
  });
});

describe(".env.example — the closing never-commit comment stays last", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../.env.example"), "utf8");
  const lines = src.split("\n");



  it("its last non-empty line is still the closing never-commit comment", () => {
    const last = [...lines].reverse().find((l) => l.trim() !== "");
    expect(last).toMatch(/^#/);
    expect(last).toMatch(/commit|\.env/i);
  });
});
