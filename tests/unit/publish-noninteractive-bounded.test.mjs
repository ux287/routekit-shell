/**
 * publish() must not prompt or wait forever. Every check reads recorded spawnSync calls.
 * No real subprocess runs: spawnSync is mocked throughout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { makeTempDir } from "../helpers/tmp.mjs";
import { readToolHandlerSource } from "../_helpers/server-source.mjs";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn() };
});

const { spawnSync } = await import("child_process");
const { publish } = await import("../../packages/mcp-rks/src/server/publish.mjs");

const URL_LINE = '    url: "git@github.com:example/fixture-mirror.git"';
const ENV_KEYS = ["GIT_TERMINAL_PROMPT", "SSH_ASKPASS_REQUIRE", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS"];
const savedEnv = {};
const roots = [];

function makeRoot({ url = true, transforms = false } = {}) {
  const root = makeTempDir("publish-noninteractive");
  roots.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  const lines = [
    "profiles:",
    "  mirror:",
    '    description: "fixture"',
    "    include:",
    '      - "notes/**"',
  ];
  if (transforms) {
    lines.push("    transforms:", '      - match: "notes/canon.**"', '        rename: "notes/rks.canon.{rest}"');
  }
  lines.push("remotes:", "  mirror-remote:");
  if (url) lines.push(URL_LINE);
  lines.push('    profile: "mirror"', '    branch: "main"');
  fs.writeFileSync(path.join(root, ".routekit", "publish-profiles.yaml"), lines.join("\n") + "\n", "utf-8");
  return root;
}

const isGitleaks = (cmd) => path.basename(String(cmd)).startsWith("gitleaks");
const isPush = (c) => c.cmd === "git" && c.args[0] === "push";
const isConfig = (c) => c.cmd === "git" && c.args[0] === "config";

/** override(cmd, args, opts) may return a result; otherwise the call succeeds. */
function arm(override = () => undefined) {
  spawnSync.mockImplementation((cmd, rawArgs, opts) => {
    const args = Array.isArray(rawArgs) ? rawArgs : [];
    const own = override(cmd, args, opts);
    if (own) return own;
    if (cmd === "git" && args[0] === "remote" && args[1] === "get-url") {
      return { status: 1, stdout: "", stderr: "not found" };
    }
    if (cmd === "git" && args[0] === "config") return { status: 1, stdout: "", stderr: "" };
    if (cmd === "git" && args[0] === "ls-tree") {
      return { status: 0, stdout: "notes/a.md\nnotes/canon.b.md\n", stderr: "" };
    }
    if (cmd === "git" && args[0] === "archive") {
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.from("") };
    }
    if (isGitleaks(cmd)) {
      fs.writeFileSync(args[args.indexOf("--report-path") + 1], "[]", "utf-8");
    }
    return { status: 0, stdout: "", stderr: "" };
  });
}

const calls = () =>
  spawnSync.mock.calls.map(([cmd, args, opts]) => ({ cmd, args: Array.isArray(args) ? args : [], opts: opts || {} }));
const pushCall = () => calls().find(isPush);
const label = (c) => `${c.cmd} ${c.args.slice(0, 2).join(" ")}`;
const run = (root, extra = {}) => publish(root, { remote: "mirror-remote", profile: "mirror", ...extra });
const pushFails = (stderr) => (cmd, args) =>
  cmd === "git" && args[0] === "push" ? { status: 128, stdout: "", stderr } : undefined;
const timedOut = () => ({
  status: null,
  signal: "SIGTERM",
  stdout: "",
  stderr: "",
  error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }),
});

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  spawnSync.mockReset();
  arm();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

describe("publish() without interactive - no prompts", () => {
  it("runs the push prompt-free by default", async () => {
    const result = await run(makeRoot());
    expect(result.ok).toBe(true);
    const env = pushCall().opts.env;
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.SSH_ASKPASS_REQUIRE).toBe("never");
    expect(env.GIT_ASKPASS).toBe("");
    expect(env.GIT_SSH_COMMAND).toMatch(/^ssh /);
    expect(env.GIT_SSH_COMMAND).toContain("-o BatchMode=yes");
    expect(env.GIT_SSH_COMMAND).toMatch(/-o ConnectTimeout=[1-9]\d*/);
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("gives every git call the prompt-free environment", async () => {
    await run(makeRoot());
    const git = calls().filter((c) => c.cmd === "git" && !isConfig(c));
    const bad = git.filter((c) => {
      const e = c.opts.env || {};
      return (
        e.GIT_TERMINAL_PROMPT !== "0" ||
        e.SSH_ASKPASS_REQUIRE !== "never" ||
        e.GIT_ASKPASS !== "" ||
        !String(e.GIT_SSH_COMMAND).includes("BatchMode=yes")
      );
    });
    expect(git.length).toBeGreaterThanOrEqual(8);
    expect(bad.map(label)).toEqual([]);
  });

  it("does not change process.env", async () => {
    const before = { ...process.env };
    await run(makeRoot());
    expect(pushCall().opts.env.GIT_TERMINAL_PROMPT).toBe("0");
    expect({ ...process.env }).toEqual(before);
  });

  it("keeps an existing GIT_SSH_COMMAND and prefers it over core.sshCommand", async () => {
    process.env.GIT_SSH_COMMAND = "ssh -i /keys/env-key";
    arm((cmd, args) =>
      args.includes("core.sshCommand") ? { status: 0, stdout: "ssh -i /keys/config-key\n", stderr: "" } : undefined,
    );
    await run(makeRoot());
    const ssh = pushCall().opts.env.GIT_SSH_COMMAND;
    expect(ssh).toContain("ssh -i /keys/env-key");
    expect(ssh).not.toContain("config-key");
    expect(ssh).toContain("-o BatchMode=yes");
    expect(ssh).toMatch(/-o ConnectTimeout=[1-9]\d*/);
  });

  it("keeps core.sshCommand when GIT_SSH_COMMAND is not set", async () => {
    arm((cmd, args) =>
      args.includes("core.sshCommand") ? { status: 0, stdout: "ssh -i /keys/config-key\n", stderr: "" } : undefined,
    );
    await run(makeRoot());
    const ssh = pushCall().opts.env.GIT_SSH_COMMAND;
    expect(ssh).toContain("ssh -i /keys/config-key");
    expect(ssh).not.toContain("\n");
    expect(ssh).toContain("-o BatchMode=yes");
  });

  it.each([
    ["ssh -o BatchMode=no -i /keys/k", "ssh -o BatchMode=yes -i /keys/k"],
    ["ssh -obatchmode=NO -i /keys/k", "ssh -obatchmode=yes -i /keys/k"],
    ['ssh -o "BatchMode no" -i /keys/k', 'ssh -o "BatchMode yes" -i /keys/k'],
    ["ssh -i /keys/BatchMode=no", "ssh -i /keys/BatchMode=no"],
  ])("changes a user's own BatchMode value to yes: %s", async (own, expected) => {
    process.env.GIT_SSH_COMMAND = own;
    await run(makeRoot());
    const ssh = pushCall().opts.env.GIT_SSH_COMMAND;
    expect(ssh.startsWith(`${expected} -o BatchMode=yes -o ConnectTimeout=`)).toBe(true);
  });

  it("changes BatchMode=no in core.sshCommand too", async () => {
    arm((cmd, args) =>
      args.includes("core.sshCommand") ? { status: 0, stdout: "ssh -o BatchMode=no\n", stderr: "" } : undefined,
    );
    await run(makeRoot());
    const ssh = pushCall().opts.env.GIT_SSH_COMMAND;
    expect(ssh).not.toMatch(/BatchMode=no/i);
    expect(ssh).toMatch(/^ssh -o BatchMode=yes /);
  });

  it("uses a quoted GIT_SSH only when no SSH command is set", async () => {
    process.env.GIT_SSH = "/opt/my tools/ssh";
    await run(makeRoot());
    expect(pushCall().opts.env.GIT_SSH_COMMAND).toMatch(/^'\/opt\/my tools\/ssh' -o BatchMode=yes /);

    spawnSync.mockReset();
    arm((cmd, args) =>
      args.includes("core.sshCommand") ? { status: 0, stdout: "ssh -i /keys/config-key\n", stderr: "" } : undefined,
    );
    await run(makeRoot());
    expect(pushCall().opts.env.GIT_SSH_COMMAND).toMatch(/^ssh -i \/keys\/config-key /);
  });

  it("never relaxes host-key checking", async () => {
    const src = ["../../packages/mcp-rks/src/server/publish.mjs", "../../packages/cli/src/cli/publish.js"]
      .map((p) => fs.readFileSync(new URL(p, import.meta.url), "utf8"))
      .join("\n");
    await run(makeRoot());
    await run(makeRoot(), { interactive: true });
    const ssh = calls().map((c) => `${c.args.join(" ")} ${(c.opts.env || {}).GIT_SSH_COMMAND || ""}`).join("\n");
    expect(ssh).toContain("BatchMode=yes");
    expect(ssh).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile/i);
    expect(src).not.toMatch(/StrictHostKeyChecking\s*[= ]\s*["'`]?(no|off|accept-new)/i);
  });
});

describe("publish() without interactive - time limits", () => {
  it("gives every spawn a timeout, with 120s for the push", async () => {
    await run(makeRoot());
    const unbounded = calls().filter((c) => !(Number.isFinite(c.opts.timeout) && c.opts.timeout > 0));
    expect(pushCall().opts.timeout).toBe(120_000);
    expect(calls().some((c) => isGitleaks(c.cmd))).toBe(true);
    expect(unbounded.map(label)).toEqual([]);
  });

  it("gives every spawn a timeout when the URL comes from a local git remote", async () => {
    arm((cmd, args) =>
      args[0] === "remote" && args[1] === "get-url"
        ? { status: 0, stdout: "git@github.com:example/local.git\n", stderr: "" }
        : undefined,
    );
    const result = await run(makeRoot({ url: false }));
    const unbounded = calls().filter((c) => !(Number.isFinite(c.opts.timeout) && c.opts.timeout > 0));
    expect(result.ok).toBe(true);
    expect(unbounded.map(label)).toEqual([]);
  });

  it("gives every dry-run spawn a timeout", async () => {
    const result = await run(makeRoot({ transforms: true }), { dryRun: true });
    const unbounded = calls().filter((c) => !(Number.isFinite(c.opts.timeout) && c.opts.timeout > 0));
    expect(result.dryRun).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.plannedRenames).toEqual([{ from: "notes/canon.b.md", to: "notes/rks.canon.b.md" }]);
    expect(calls().filter((c) => c.args[0] === "ls-tree").length).toBe(1);
    expect(unbounded.map(label)).toEqual([]);
  });

  it("keeps the sum of all limits at or below 900s", async () => {
    await run(makeRoot());
    const total = calls().reduce((sum, c) => sum + c.opts.timeout, 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(900_000);
  });
});

describe("publish() push failures", () => {
  it("a push killed at its limit returns network_timeout, the limit and an unknown mirror state", async () => {
    arm((cmd, args) => (args[0] === "push" ? timedOut() : undefined));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("network_timeout");
    expect(result.error).toMatch(/120/);
    expect(result.error).toMatch(/unknown/i);
    expect(result.error).toMatch(/network/i);
    expect(result.error).toMatch(/retry/i);
  });

  it("an SSH connect timeout returns network_timeout", async () => {
    arm(pushFails("ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository."));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("network_timeout");
    expect(result.error).toMatch(/retry/i);
  });

  it("an unknown host key returns ssh_host_key_unknown with the ssh -T step", async () => {
    arm(pushFails("No ED25519 host key is known for github.com and you have requested strict checking.\nHost key verification failed.\nfatal: Could not read from remote repository."));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("ssh_host_key_unknown");
    expect(result.error).toContain("ssh -T git@github.com");
    expect(result.error).toMatch(/terminal/i);
  });

  it("a bare host key verification failure returns ssh_host_key_unknown", async () => {
    arm(pushFails("Host key verification failed.\nfatal: Could not read from remote repository."));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("ssh_host_key_unknown");
  });

  it("a changed host key returns push_failed and never advice to accept it", async () => {
    arm(pushFails("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed."));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("push_failed");
    expect(result.error).toContain("REMOTE HOST IDENTIFICATION HAS CHANGED");
    expect(result.error).not.toMatch(/accept/i);
  });

  it("a denied key returns ssh_auth_denied with the key step", async () => {
    arm(pushFails("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("ssh_auth_denied");
    expect(result.error).toMatch(/(add|load)[\s\S]*SSH key/i);
  });

  it("any other push failure returns push_failed with git's stderr", async () => {
    arm(pushFails("remote: pre-receive hook declined xyz-marker"));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("push_failed");
    expect(result.error).toContain("pre-receive hook declined xyz-marker");
  });
});

describe("publish() setup failures", () => {
  const inTmp = (opts) => path.basename(String(opts?.cwd)) === "publish-tmp";
  const steps = {
    "git init": (cmd, args) => args[0] === "init",
    "git add": (cmd, args) => cmd === "git" && args[0] === "add",
    "git commit": (cmd, args) => args[0] === "commit",
    "git remote add": (cmd, args, opts) => args[0] === "remote" && args[1] === "add" && inTmp(opts),
  };

  async function outcomes(failure) {
    const out = [];
    for (const [name, match] of Object.entries(steps)) {
      spawnSync.mockReset();
      arm((cmd, args, opts) => (match(cmd, args, opts) ? failure() : undefined));
      const r = await run(makeRoot());
      out.push({
        name,
        ok: r.ok,
        hasReason: typeof r.reason === "string" && r.reason.length > 0,
        named: String(r.error).includes(name),
        pushed: calls().some(isPush),
      });
    }
    return out;
  }
  const expected = Object.keys(steps).map((name) => ({ name, ok: false, hasReason: true, named: true, pushed: false }));

  it("a failed init, add, commit or remote add returns a named error and no push", async () => {
    const seen = await outcomes(() => ({ status: 1, stdout: "", stderr: "boom" }));
    expect(seen).toEqual(expected);
  });

  it("a timed-out init, add, commit or remote add returns a named error and no push", async () => {
    const seen = await outcomes(timedOut);
    expect(seen).toEqual(expected);
  });

  it("a failed project remote setup returns a non-empty error and no push", async () => {
    arm((cmd, args, opts) =>
      args[0] === "remote" && args[1] === "add" && !inTmp(opts) ? timedOut() : undefined,
    );
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/\w/);
    expect(result.error).toContain("git remote add");
    expect(calls().some(isPush)).toBe(false);
  });

  it("a local remote URL that cannot be read returns a named error and no push", async () => {
    let reads = 0;
    arm((cmd, args) => {
      if (args[0] !== "remote" || args[1] !== "get-url") return undefined;
      reads += 1;
      return reads === 1 ? { status: 0, stdout: "git@github.com:example/local.git\n", stderr: "" } : timedOut();
    });
    const result = await run(makeRoot({ url: false }));
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/\w/);
    expect(result.error).toContain("git remote get-url");
    expect(calls().some(isPush)).toBe(false);
  });

  it.each([true, false])("a timed-out first URL check is named, not reported as not found (url configured: %s)", async (url) => {
    arm((cmd, args) => (args[0] === "remote" && args[1] === "get-url" ? timedOut() : undefined));
    const result = await run(makeRoot({ url }));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("git_remote_get_url_timeout");
    expect(result.error).toContain("git remote get-url timed out");
    expect(result.error).not.toMatch(/not found/);
    expect(calls().some(isPush)).toBe(false);
  });

  it.each([
    ["a timeout", timedOut, "git_config_core_sshCommand_timeout"],
    ["exit status 3", () => ({ status: 3, stdout: "", stderr: "bad config" }), "git_config_core_sshCommand_failed"],
  ])("%s while reading core.sshCommand is a named failure and no push", async (_label, failure, reason) => {
    arm((cmd, args) => (args[0] === "config" ? failure() : undefined));
    const result = await run(makeRoot());
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(reason);
    expect(calls().some(isPush)).toBe(false);
  });

  it("removes the export and the scan report on every failure", async () => {
    const points = {
      ...steps,
      archive: (cmd, args) => args[0] === "archive",
      tar: (cmd) => cmd === "tar",
      scan: (cmd) => isGitleaks(cmd),
      push: (cmd, args) => args[0] === "push",
    };
    const problems = [];
    for (const [name, match] of Object.entries(points)) {
      for (const failure of [timedOut, () => ({ status: 2, stdout: "", stderr: "boom" })]) {
        spawnSync.mockReset();
        arm((cmd, args, opts) => {
          if (!match(cmd, args, opts)) return undefined;
          fs.writeFileSync(path.join(root, ".rks", "publish-secret-scan.json"), "[]", "utf-8");
          return failure();
        });
        const root = makeRoot();
        const result = await run(root);
        if (result.ok !== false) problems.push(`${name}: not failed`);
        if (fs.existsSync(path.join(root, ".rks", "publish-tmp"))) problems.push(`${name}: export left`);
        if (fs.existsSync(path.join(root, ".rks", "publish-secret-scan.json"))) problems.push(`${name}: report left`);
      }
    }
    expect(problems).toEqual([]);
    expect(Object.keys(points).length).toBe(8);
  });
});

describe("publish() unchanged behavior and interactive mode", () => {
  it("commits the snapshot without signing in both modes", async () => {
    await run(makeRoot(), { message: "Snap" });
    await run(makeRoot(), { message: "Snap", interactive: true });
    const commits = calls().filter((c) => c.cmd === "git" && c.args[0] === "commit").map((c) => c.args);
    const want = ["commit", "--no-gpg-sign", "-m", "Snap"];
    expect(commits).toEqual([want, want]);
  });

  it("interactive: true leaves prompts on and limits every spawn except the push", async () => {
    const result = await run(makeRoot(), { interactive: true });
    const push = pushCall();
    const env = push.opts.env || process.env;
    const unbounded = calls().filter((c) => !(Number.isFinite(c.opts.timeout) && c.opts.timeout > 0));
    expect(result.ok).toBe(true);
    expect(env.GIT_TERMINAL_PROMPT).toBeUndefined();
    expect(env.SSH_ASKPASS_REQUIRE).toBeUndefined();
    expect(env.GIT_ASKPASS).toBeUndefined();
    expect(String(env.GIT_SSH_COMMAND || "")).not.toContain("BatchMode");
    expect(unbounded.map(label)).toEqual(["git push -f"]);
  });

  it("a successful publish returns the same result as before", async () => {
    const result = await run(makeRoot());
    expect(result).toEqual({
      ok: true,
      remote: "mirror-remote",
      branch: "main",
      profile: "mirror",
      excludePatterns: [],
      includePatterns: ["notes/**"],
      message: 'Published to mirror-remote/main using profile "mirror"',
    });
  });

  it("rks_publish and rks_release never ask for interactive mode", () => {
    const release = fs.readFileSync(
      new URL("../../packages/mcp-rks/src/server/git/git-release.mjs", import.meta.url),
      "utf8",
    );
    const at = release.indexOf("await publish(projectRoot, {");
    const callText = release.slice(at, release.indexOf("});", at));
    expect(at).toBeGreaterThan(-1);
    expect(callText).not.toMatch(/interactive/);
    expect(readToolHandlerSource("rks_publish")).toMatch(/await publish\(/);
    expect(readToolHandlerSource("rks_publish")).not.toMatch(/interactive|\.\.\.input/);
  });
});
