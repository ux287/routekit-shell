// backlog.feat.remote-http-entry-oauth-stable-endpoint
// Spawns the real bin in oauth mode against a temp repo with a linked worktree, reusing the fixture
// pattern of tests/integration/mcp-rks-http-entry.test.mjs (RKS_REMOTE_PORT=0, RKS_REMOTE_BOOT_INDEX=skip,
// listening-line parse). Every spawn carries a setTimeout kill guard cleared on close; every spawnSync
// carries timeout. Signing keys, the JWKS and tokens are generated locally, and the JWKS is served by a
// 127.0.0.1 HTTP server this test starts (RKS_REMOTE_OAUTH_JWKS_URI). No provider, no external network.
//
// SAFETY: the primary checkout and every linked worktree live inside one fresh temp dir; every spawned
// entry and every JWKS server is stopped in afterAll.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(ROOT, "packages/mcp-rks/bin/mcp-rks-http.mjs");
const SPAWN_MS = 15_000;
const BOOT_WAIT_MS = 60_000;
const KILL_GUARD_MS = 180_000;
const PROJECT_ID = "http-oauth-fixture";
const ACTOR = "grokbot";
const SUBJECT = "owner-subject-1";
const OTHER_SUBJECT = "someone-else";
const PUBLIC_URL = "https://rks-oauth.example.test";
const PUBLIC_HOST = "rks-oauth.example.test";
const ISSUER = "https://issuer.oauth.example.test/";
const AUDIENCE = `${PUBLIC_URL}/mcp`;
const SECRET = `bearer-${crypto.randomBytes(24).toString("hex")}`;
const UNAVAILABLE_LINE = /^\[mcp-rks-http\] oauth key source unavailable \(([a-z_]+)\)$/m;

const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-rks-http-oauth-")));
const primary = path.join(tmpBase, "primary");
const tmpHome = path.join(tmpBase, "home");
const registryPath = path.join(tmpBase, "registry.jsonl");
const entries = [];
const jwksServers = [];

const keyA = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyB = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyStray = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwkOf = (kp, kid) => ({ ...kp.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" });
const JWK_A = jwkOf(keyA, "kid-a");
const JWK_B = jwkOf(keyB, "kid-b");

function mint({ keyPair = keyA, kid = "kid-a", payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: SUBJECT, iat: now, exp: now + 600, ...payload })).toString("base64url");
  const sig = crypto.sign("sha256", Buffer.from(`${h}.${p}`), keyPair.privateKey).toString("base64url");
  return `${h}.${p}.${sig}`;
}

function gitEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return env;
}

function git(cwd, args) {
  if (!fs.realpathSync(cwd).startsWith(tmpBase)) throw new Error(`refusing git outside the temp base: ${cwd}`);
  const r = spawnSync("git", args, { cwd, env: gitEnv(), encoding: "utf8", timeout: SPAWN_MS });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeFixture() {
  fs.mkdirSync(tmpHome, { recursive: true });
  for (const d of [".rks", "routekit", "notes", ".routekit/hooks"]) fs.mkdirSync(path.join(primary, d), { recursive: true });
  fs.writeFileSync(path.join(primary, ".routekit", "hooks", ".gitkeep"), "");
  fs.writeFileSync(path.join(primary, ".rks", "project.json"), JSON.stringify({ id: PROJECT_ID, root: primary, kgFile: "routekit/kg.yaml", notes: { vaultPath: "notes" } }, null, 2));
  fs.writeFileSync(path.join(primary, "routekit", "kg.yaml"), `project: ${PROJECT_ID}\n`);
  fs.writeFileSync(path.join(primary, "notes", "fixture.oauth-note.md"), `---\nid: "fixture.oauth-note"\ntitle: "Oauth Fixture"\n---\n\nbody\n`);
  fs.writeFileSync(path.join(primary, ".gitignore"), ".env\n.rks/session/\n.rks/telemetry/\n.rks/state/\n");
  git(primary, ["init", "-b", "main"]);
  git(primary, ["config", "user.email", "oauth@test.invalid"]);
  git(primary, ["config", "user.name", "Oauth Test"]);
  git(primary, ["config", "commit.gpgsign", "false"]);
  git(primary, ["add", "-A"]);
  git(primary, ["commit", "-m", "fixture", "--no-verify"]);
  const common = path.resolve(primary, git(primary, ["rev-parse", "--git-common-dir"]));
  if (!fs.realpathSync(common).startsWith(tmpBase)) throw new Error(`temp repo common dir escaped: ${common}`);
  fs.writeFileSync(registryPath, JSON.stringify({ id: PROJECT_ID, root: primary, path: primary }) + "\n");
}

let wtCounter = 0;
/** A fresh linked worktree; its .env carries the given content (no bearer by default). */
function makeWorktree(dotenv = "") {
  wtCounter += 1;
  const wt = path.join(tmpBase, `wt-${wtCounter}`);
  git(primary, ["worktree", "add", "-b", `remote/oauth-${wtCounter}`, wt]);
  fs.writeFileSync(path.join(wt, ".env"), dotenv);
  return wt;
}

/** A 127.0.0.1 JWKS server whose key set and status can change; counts requests. */
async function startJwksServer(keys = [JWK_A]) {
  const state = { keys, status: 200, requests: 0, url: null };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    if (state.status !== 200) { res.writeHead(state.status).end("error"); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: state.keys }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${server.address().port}/jwks`;
  state.stop = () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
  jwksServers.push(state);
  return state;
}

function childEnv(worktree, extra = {}) {
  const env = gitEnv();
  for (const k of Object.keys(env)) {
    if (k.startsWith("RKS_") || k.startsWith("ROUTEKIT_") || k === "CLAUDE_PROJECT_DIR" || k === "NODE_ENV" || k === "DENDRON_VAULT_PATH") delete env[k];
  }
  env.HOME = tmpHome;
  env.VITEST = env.VITEST || "true";
  env.RKS_REGISTRY_PATH = registryPath;
  env.RKS_REMOTE_ROOT = worktree;
  env.RKS_ACTOR = ACTOR;
  env.RKS_REMOTE_PORT = "0";
  env.RKS_TELEMETRY_BUFFER_SIZE = "1";
  env.RKS_REMOTE_BOOT_INDEX = "skip";
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function oauthEnv(jwks, extra = {}) {
  return {
    RKS_REMOTE_AUTH: "oauth",
    RKS_REMOTE_PUBLIC_URL: PUBLIC_URL,
    RKS_REMOTE_OAUTH_ISSUER: ISSUER,
    RKS_REMOTE_OAUTH_SUBJECTS: `${SUBJECT}, another-allowed`,
    RKS_REMOTE_OAUTH_JWKS_URI: jwks.url,
    ...extra,
  };
}

async function startEntry(worktree, extra = {}) {
  const child = spawn(process.execPath, [BIN], { env: childEnv(worktree, extra), cwd: tmpBase, stdio: ["ignore", "pipe", "pipe"] });
  const guard = setTimeout(() => child.kill("SIGKILL"), KILL_GUARD_MS);
  let output = "";
  const exited = new Promise((resolve) => child.on("close", (code, signal) => { clearTimeout(guard); resolve({ code, signal }); }));
  const entry = { child, exited, worktree, output: () => output, port: null };
  entries.push(entry);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`entry did not start within ${BOOT_WAIT_MS}ms:\n${output}`)), BOOT_WAIT_MS);
    const onData = (buf) => {
      output += buf.toString();
      const m = /listening on http:\/\/([^\s/]+):(\d+)\/mcp/.exec(output);
      if (m) { clearTimeout(timer); entry.port = Number(m[2]); resolve(); }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    exited.then(({ code }) => { clearTimeout(timer); reject(new Error(`entry exited (${code}) before listening:\n${output}`)); });
  });
  entry.url = `http://127.0.0.1:${entry.port}/mcp`;
  return entry;
}

async function stopEntry(entry) {
  if (entry.child.exitCode !== null || entry.child.signalCode !== null) return entry.exited;
  entry.child.kill("SIGTERM");
  const t = setTimeout(() => entry.child.kill("SIGKILL"), 5_000);
  const r = await entry.exited;
  clearTimeout(t);
  return r;
}

function runBoot(worktree, extra = {}, args = []) {
  return spawnSync(process.execPath, [BIN, ...args], { env: childEnv(worktree, extra), cwd: tmpBase, encoding: "utf8", timeout: SPAWN_MS });
}

const INIT_BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });

/** A raw HTTP request (node:http, so Host can be set). Resolves { status, headers, body }. */
function rawRequest(port, { method = "POST", path: p = "/mcp", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, timeout: SPAWN_MS }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    req.end(method === "GET" ? undefined : body);
  });
}

const initWith = (entry, token, headers = {}) => rawRequest(entry.port, { headers: { authorization: `Bearer ${token}`, ...headers }, body: INIT_BODY });

async function connectClient(entry, token) {
  const transport = new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name: "mcp-rks-http-oauth-test", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

async function waitFor(fn, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const CHALLENGE = `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`;

function expectNoConfiguredValues(text, jwks) {
  for (const v of [PUBLIC_URL, PUBLIC_HOST, ISSUER, jwks.url, SUBJECT]) expect(text, v).not.toContain(v);
}

let mainJwks;
let mainWt;
let main;

beforeAll(async () => {
  makeFixture();
  mainJwks = await startJwksServer([JWK_A]);
  mainWt = makeWorktree("");
  main = await startEntry(mainWt, oauthEnv(mainJwks));
}, 120_000);

afterAll(async () => {
  await Promise.all(entries.map(stopEntry));
  await Promise.all(jwksServers.map((s) => s.stop().catch(() => {})));
  fs.rmSync(tmpBase, { recursive: true, force: true });
}, 60_000);

describe("mcp-rks-http oauth mode", () => {
  it("unauthenticated POST /mcp gets 401 with resource_metadata under RKS_REMOTE_PUBLIC_URL", async () => {
    const r = await rawRequest(main.port, { body: INIT_BODY });
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toBe(CHALLENGE);
    expect(r.headers["mcp-session-id"]).toBeUndefined();
  });

  it("protected-resource metadata is served without a bearer at the root and the /mcp path-suffixed form", async () => {
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await rawRequest(main.port, { method: "GET", path: p });
      expect(r.status, p).toBe(200);
      const doc = JSON.parse(r.body);
      expect(doc.resource).toBe(AUDIENCE);
      expect(doc.authorization_servers).toContain(ISSUER);
      expect(doc).not.toHaveProperty("scopes_supported");
    }
  });

  it("tokens with a wrong aud, a wrong iss, an expired exp or a bad signature get 401 with no MCP session", async () => {
    const now = Math.floor(Date.now() / 1000);
    const bad = [
      mint({ payload: { aud: "https://elsewhere.example.test/mcp" } }),
      mint({ payload: { iss: "https://evil.example.test/" } }),
      mint({ payload: { exp: now - 3600 } }),
      mint({ keyPair: keyStray, kid: "kid-a" }),
    ];
    for (const token of bad) {
      const r = await initWith(main, token);
      expect(r.status).toBe(401);
      expect(r.headers["www-authenticate"]).toBe(CHALLENGE);
      expect(JSON.parse(r.body)).toEqual({ error: "unauthorized" });
      expect(r.headers["mcp-session-id"]).toBeUndefined();
    }
  });

  it("a valid token for an allowed subject reaches the session router", async () => {
    const r = await initWith(main, mint());
    expect(r.status).toBe(200);
    expect(typeof r.headers["mcp-session-id"]).toBe("string");
  });

  it("a valid token for a subject not in RKS_REMOTE_OAUTH_SUBJECTS gets 403", async () => {
    const r = await initWith(main, mint({ payload: { sub: OTHER_SUBJECT } }));
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toEqual({ error: "forbidden" });
    expect(r.headers["mcp-session-id"]).toBeUndefined();
  });

  it("an admitted token session acts as the pinned RKS_ACTOR, not the token subject", async () => {
    const client = await connectClient(main, mint());
    try {
      const res = await client.callTool({ name: "rks_governor_init", arguments: { projectId: PROJECT_ID } });
      const init = JSON.parse(res?.content?.[0]?.text ?? "{}");
      expect(init.ok).toBe(true);
      const sessionFile = path.join(mainWt, ".rks", "session", "governor", `${init.token}.json`);
      const session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
      expect(session.actor).toBe(ACTOR);
      expect(session.actor).not.toBe(SUBJECT);
      if ("actor" in init && init.actor !== null) expect(init.actor).toBe(ACTOR);
      await client.callTool({ name: "rks_governor_end", arguments: { projectId: PROJECT_ID, _governorToken: init.token } });
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("boot refuses oauth mode without an https RKS_REMOTE_PUBLIC_URL or without RKS_REMOTE_OAUTH_ISSUER", () => {
    const cases = [
      [{ RKS_REMOTE_PUBLIC_URL: undefined }, "public_url_missing"],
      [{ RKS_REMOTE_PUBLIC_URL: "http://rks-oauth.example.test" }, "public_url_not_https"],
      [{ RKS_REMOTE_OAUTH_ISSUER: undefined }, "oauth_issuer_missing"],
    ];
    for (const [extra, reason] of cases) {
      const r = runBoot(mainWt, oauthEnv(mainJwks, extra));
      expect(r.status, reason).not.toBe(0);
      expect(r.stderr).toContain(`refusing to boot (${reason})`);
      expect(r.stderr).not.toContain("listening on");
      expectNoConfiguredValues(r.stderr, mainJwks);
    }
  });

  it("the RKS_REMOTE_PUBLIC_URL host passes DNS-rebinding protection without RKS_REMOTE_ALLOWED_HOSTS", async () => {
    const ok = await initWith(main, mint(), { host: PUBLIC_HOST });
    expect(ok.status).toBe(200);
    expect(typeof ok.headers["mcp-session-id"]).toBe("string");
    const refused = await initWith(main, mint(), { host: "unlisted.example.test" });
    expect(refused.status).toBe(403);
    // The DNS-rebinding refusal, not the subject 403 (whose body is {"error":"forbidden"}).
    expect(refused.body).toContain("Invalid Host header");
    expect(refused.headers["mcp-session-id"]).toBeUndefined();
  });

  it("--help documents oauth mode and the owner setup steps", () => {
    const r = runBoot(mainWt, {}, ["--help"]);
    expect(r.status).toBe(0);
    for (const v of ["RKS_REMOTE_AUTH", "RKS_REMOTE_PUBLIC_URL", "RKS_REMOTE_OAUTH_ISSUER", "RKS_REMOTE_OAUTH_SUBJECTS", "RKS_REMOTE_OAUTH_JWKS_URI"]) expect(r.stdout, v).toContain(v);
    expect(r.stdout).toMatch(/stable public https URL/);
    for (const step of ["1.", "2.", "3.", "4.", "5."]) expect(r.stdout).toContain(`  ${step}`);
  });

  it("a key-source failure answers 503 auth_unavailable and logs only the fixed reason line", async () => {
    const jwks = await startJwksServer([JWK_A]);
    jwks.status = 500;
    const entry = await startEntry(makeWorktree(""), oauthEnv(jwks));
    const token = mint();
    const r = await initWith(entry, token);
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body)).toEqual({ error: "auth_unavailable" });
    expect(r.headers["www-authenticate"]).toBeUndefined();
    expect(r.headers["mcp-session-id"]).toBeUndefined();
    const line = await waitFor(() => UNAVAILABLE_LINE.exec(entry.output()));
    expect(line).toBeTruthy();
    expect(["discovery_failed", "discovery_issuer_mismatch", "jwks_fetch_failed", "jwks_invalid"]).toContain(line[1]);
    expect(entry.output()).not.toContain(token);
    expectNoConfiguredValues(line[0], jwks);
    await stopEntry(entry);
  }, 120_000);

  it("keys are fetched lazily, never at boot or for the metadata routes", async () => {
    const jwks = await startJwksServer([JWK_A]);
    const entry = await startEntry(makeWorktree(""), oauthEnv(jwks));
    await rawRequest(entry.port, { method: "GET", path: "/.well-known/oauth-protected-resource" });
    await rawRequest(entry.port, { method: "GET", path: "/.well-known/oauth-protected-resource/mcp" });
    await rawRequest(entry.port, { body: INIT_BODY });
    expect(jwks.requests).toBe(0);
    const r = await initWith(entry, mint());
    expect(r.status).toBe(200);
    expect(jwks.requests).toBe(1);
    await stopEntry(entry);
  }, 120_000);

  it("the static RKS_REMOTE_BEARER is refused 401 in oauth mode", async () => {
    // The bearer IS configured in this entry's worktree .env, so a 401 shows oauth mode ignores it.
    const entry = await startEntry(makeWorktree(`RKS_REMOTE_BEARER=${SECRET}\n`), oauthEnv(mainJwks));
    const r = await initWith(entry, SECRET);
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toBe(CHALLENGE);
    expect(r.headers["mcp-session-id"]).toBeUndefined();
    await stopEntry(entry);
  }, 120_000);

  it("oauth mode boots without RKS_REMOTE_BEARER", () => {
    expect(fs.readFileSync(path.join(mainWt, ".env"), "utf8")).not.toContain("RKS_REMOTE_BEARER");
    expect(main.output()).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+\/mcp/);
  });

  it("boot refuses an unknown RKS_REMOTE_AUTH, empty subjects and a non-loopback http JWKS URI", () => {
    const cases = [
      [{ RKS_REMOTE_AUTH: "basic-xyzzy" }, "remote_auth_invalid", "basic-xyzzy"],
      [{ RKS_REMOTE_OAUTH_SUBJECTS: " , " }, "oauth_subjects_missing", null],
      [{ RKS_REMOTE_OAUTH_JWKS_URI: "http://keys.example.test/jwks" }, "oauth_jwks_uri_invalid", "keys.example.test"],
    ];
    for (const [extra, reason, value] of cases) {
      const r = runBoot(mainWt, oauthEnv(mainJwks, extra));
      expect(r.status, reason).not.toBe(0);
      expect(r.stderr).toContain(`refusing to boot (${reason})`);
      expect(r.stderr).not.toContain("listening on");
      if (value) expect(r.stderr).not.toContain(value);
      expectNoConfiguredValues(r.stderr, mainJwks);
    }
  });

  it("checkBootEnv applies the oauth gate and leaves bearer mode unchanged", async () => {
    const { checkBootEnv } = await import("../../packages/mcp-rks/bin/mcp-rks-http.mjs");
    const base = { RKS_REMOTE_ROOT: mainWt, RKS_ACTOR: ACTOR };
    const oauth = { ...base, RKS_REMOTE_AUTH: "oauth", RKS_REMOTE_PUBLIC_URL: PUBLIC_URL, RKS_REMOTE_OAUTH_ISSUER: ISSUER, RKS_REMOTE_OAUTH_SUBJECTS: SUBJECT };
    expect(checkBootEnv(oauth)).toBeNull();
    for (const bad of [`${PUBLIC_URL}/path`, `${PUBLIC_URL}/?q=1`, `${PUBLIC_URL}/#frag`]) {
      expect(checkBootEnv({ ...oauth, RKS_REMOTE_PUBLIC_URL: bad })?.reason, bad).toBe("public_url_invalid");
    }
    expect(checkBootEnv({ ...oauth, RKS_REMOTE_OAUTH_ISSUER: "http://issuer.oauth.example.test/" })?.reason).toBe("oauth_issuer_invalid");
    expect(checkBootEnv({ ...oauth, RKS_REMOTE_OAUTH_JWKS_URI: "http://127.0.0.1:9/jwks" })).toBeNull();
    expect(checkBootEnv({ ...oauth, RKS_REMOTE_OAUTH_JWKS_URI: "http://localhost:9/jwks" })).toBeNull();
    for (const mode of [undefined, "", "bearer"]) {
      const env = { ...base, ...(mode === undefined ? {} : { RKS_REMOTE_AUTH: mode }) };
      expect(checkBootEnv(env)?.reason, String(mode)).toBe("bearer_missing");
      expect(checkBootEnv({ ...env, RKS_REMOTE_BEARER: "short" })?.reason, String(mode)).toBe("bearer_too_short");
      expect(checkBootEnv({ ...env, RKS_REMOTE_BEARER: SECRET })).toBeNull();
    }
  });

  it("an unknown kid triggers one JWKS refresh and a rotated-in key is admitted", async () => {
    const jwks = await startJwksServer([JWK_A]);
    const entry = await startEntry(makeWorktree(""), oauthEnv(jwks));
    expect((await initWith(entry, mint())).status).toBe(200);
    expect(jwks.requests).toBe(1);
    jwks.keys = [JWK_A, JWK_B];
    const rotated = await initWith(entry, mint({ keyPair: keyB, kid: "kid-b" }));
    expect(rotated.status).toBe(200);
    expect(typeof rotated.headers["mcp-session-id"]).toBe("string");
    expect(jwks.requests).toBe(2);
    // Inside the 60-second window opened by that refresh: no further fetch, 401.
    const stray = await initWith(entry, mint({ keyPair: keyStray, kid: "kid-stray" }));
    expect(stray.status).toBe(401);
    expect(stray.headers["www-authenticate"]).toBe(CHALLENGE);
    expect(jwks.requests).toBe(2);
    await stopEntry(entry);
  }, 120_000);

  it("a failed unknown-kid refresh answers 503 auth_unavailable", async () => {
    const jwks = await startJwksServer([JWK_A]);
    const entry = await startEntry(makeWorktree(""), oauthEnv(jwks));
    expect((await initWith(entry, mint())).status).toBe(200);
    await jwks.stop();
    const token = mint({ keyPair: keyB, kid: "kid-b" });
    const r = await initWith(entry, token);
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body)).toEqual({ error: "auth_unavailable" });
    expect(r.headers["www-authenticate"]).toBeUndefined();
    expect(r.headers["mcp-session-id"]).toBeUndefined();
    const line = await waitFor(() => UNAVAILABLE_LINE.exec(entry.output()));
    expect(line?.[0]).toBe("[mcp-rks-http] oauth key source unavailable (jwks_fetch_failed)");
    expect(entry.output()).not.toContain(token);
    await stopEntry(entry);
  }, 120_000);
});

describe("mcp-rks-http bearer mode", () => {
  it("the well-known metadata path still gets 401 with www-authenticate Bearer", async () => {
    const entry = await startEntry(makeWorktree(`RKS_REMOTE_BEARER=${SECRET}\n`));
    const r = await rawRequest(entry.port, { method: "GET", path: "/.well-known/oauth-protected-resource" });
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toBe("Bearer");
    await stopEntry(entry);
  }, 120_000);
});
