// backlog.feat.remote-http-entry-oauth-stable-endpoint
// Keys and tokens are generated locally (node:crypto key pairs, local JWKS objects); fetch is injected.
// No provider, no network.
import { describe, it, expect, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import {
  PROTECTED_RESOURCE_PATH,
  ACCEPTED_ALGS,
  TOKEN_REFUSAL_REASONS,
  KEY_SOURCE_FAILURE_REASONS,
  protectedResourceMetadata,
  wwwAuthenticate,
  validateAccessToken,
  createKeySource,
} from "../../packages/mcp-rks/src/shared/remote-oauth.mjs";

const PUBLIC_URL = "https://rks.example.test";
const ISSUER = "https://issuer.example.test/";
const AUDIENCE = `${PUBLIC_URL}/mcp`;
const NOW = 1_800_000_000;

const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaOther = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });

function jwkOf(keyPair, kid, extra = {}) {
  return { ...keyPair.publicKey.export({ format: "jwk" }), kid, ...extra };
}

const JWKS = { keys: [jwkOf(rsa, "rsa-1"), jwkOf(ec, "ec-1")] };

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

/** Sign a token. alg RS256 or ES256 signs with keyPair; any other alg gets the given raw signature. */
function sign({ header = {}, payload = {}, keyPair = rsa, alg = "RS256", kid = "rsa-1", rawSig } = {}) {
  const h = b64({ alg, typ: "JWT", ...(kid === null ? {} : { kid }), ...header });
  const p = b64({ iss: ISSUER, aud: AUDIENCE, sub: "owner-1", exp: NOW + 600, iat: NOW, ...payload });
  const data = Buffer.from(`${h}.${p}`);
  let sig;
  if (rawSig !== undefined) sig = rawSig;
  else if (alg === "ES256") sig = crypto.sign("sha256", data, { key: keyPair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  else if (alg === "RS256") sig = crypto.sign("sha256", data, keyPair.privateKey).toString("base64url");
  else sig = "";
  return `${h}.${p}.${sig}`;
}

const opts = (extra = {}) => ({ issuer: ISSUER, audience: AUDIENCE, jwks: JWKS, nowSec: NOW, clockSkewSec: 60, ...extra });

/** A fetch stub serving a URL -> response map; records every requested URL. */
function stubFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push(String(url));
    const route = typeof routes === "function" ? routes(String(url), init) : routes[String(url)];
    const r = await route;
    if (r === undefined) return new Response("not found", { status: 404 });
    if (r instanceof Error) throw r;
    if (r instanceof Response) return r;
    return new Response(typeof r === "string" ? r : JSON.stringify(r), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { impl, calls };
}

const JWKS_URL = "https://issuer.example.test/jwks";

afterEach(() => { vi.useRealTimers(); });

describe("remote-oauth", () => {
  it("protectedResourceMetadata names the resource URL and the issuer", () => {
    const m = protectedResourceMetadata({ publicUrl: PUBLIC_URL, issuer: ISSUER });
    expect(m.resource).toBe(`${PUBLIC_URL}/mcp`);
    expect(m.authorization_servers).toContain(ISSUER);
    expect(m).not.toHaveProperty("scopes_supported");
  });

  it("wwwAuthenticate carries resource_metadata under the public URL", () => {
    expect(wwwAuthenticate(PUBLIC_URL)).toBe(`Bearer resource_metadata="${PUBLIC_URL}${PROTECTED_RESOURCE_PATH}"`);
  });

  it("validateAccessToken admits a valid locally signed token", () => {
    expect(validateAccessToken(sign(), opts())).toEqual({ ok: true, sub: "owner-1" });
  });

  it("validateAccessToken refuses a token whose aud is not the resource URL", () => {
    expect(validateAccessToken(sign({ payload: { aud: "https://other.example.test/mcp" } }), opts())).toEqual({ ok: false, reason: "wrong_aud" });
  });

  it("validateAccessToken refuses a token whose iss is not the issuer", () => {
    expect(validateAccessToken(sign({ payload: { iss: "https://evil.example.test/" } }), opts())).toEqual({ ok: false, reason: "wrong_iss" });
  });

  it("validateAccessToken refuses an expired token", () => {
    const token = sign({ payload: { exp: NOW - 60 } });
    expect(validateAccessToken(token, opts())).toEqual({ ok: false, reason: "expired" });
    expect(validateAccessToken(sign({ payload: { exp: NOW - 59 } }), opts()).ok).toBe(true);
    expect(validateAccessToken(sign({ payload: { exp: NOW - 100 } }), opts()).reason).toBe("expired");
  });

  it("validateAccessToken refuses a token signed by a key not in the JWKS", () => {
    // kid names a JWKS key, but a different private key made the signature.
    expect(validateAccessToken(sign({ keyPair: rsaOther, kid: "rsa-1" }), opts())).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("the exported reason lists and accepted algs are fixed", () => {
    expect([...TOKEN_REFUSAL_REASONS]).toEqual(["malformed", "alg_refused", "unknown_kid", "bad_signature", "wrong_iss", "wrong_aud", "expired", "not_yet_valid"]);
    expect([...KEY_SOURCE_FAILURE_REASONS]).toEqual(["discovery_failed", "discovery_issuer_mismatch", "jwks_fetch_failed", "jwks_invalid"]);
    expect([...ACCEPTED_ALGS]).toEqual(["RS256", "ES256"]);
  });

  it("validateAccessToken returns malformed without throwing for structurally invalid tokens", () => {
    const good = sign();
    const [h, p, s] = good.split(".");
    const cases = [
      undefined, null, 42, {}, "",
      "a.b", "a.b.c.d",
      `${b64(["not", "object"])}.${p}.${s}`,
      `${h}.${Buffer.from("not json").toString("base64url")}.${s}`,
      `${h}.${p}.${s}+/`,
      sign({ payload: { exp: "soon" } }),
      sign({ payload: { sub: "" } }),
      sign({ payload: { sub: undefined } }),
    ];
    for (const t of cases) {
      let r;
      expect(() => { r = validateAccessToken(t, opts()); }).not.toThrow();
      expect(r, String(t)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("validateAccessToken refuses alg none, HS256 and an alg that does not fit the key with alg_refused", () => {
    expect(validateAccessToken(sign({ alg: "none", rawSig: "" }), opts()).reason).toBe("alg_refused");
    const hsHeader = b64({ alg: "HS256", typ: "JWT", kid: "rsa-1" });
    const hsPayload = b64({ iss: ISSUER, aud: AUDIENCE, sub: "owner-1", exp: NOW + 600 });
    const hsSig = crypto.createHmac("sha256", "secret").update(`${hsHeader}.${hsPayload}`).digest("base64url");
    expect(validateAccessToken(`${hsHeader}.${hsPayload}.${hsSig}`, opts()).reason).toBe("alg_refused");
    // RS256 header whose kid selects the EC P-256 key.
    expect(validateAccessToken(sign({ alg: "RS256", kid: "ec-1" }), opts()).reason).toBe("alg_refused");
  });

  it("validateAccessToken refuses a missing or unknown kid with unknown_kid", () => {
    expect(validateAccessToken(sign({ kid: null }), opts()).reason).toBe("unknown_kid");
    expect(validateAccessToken(sign({ kid: "nope" }), opts()).reason).toBe("unknown_kid");
    // The signing key's public half is in the JWKS, but under a different kid: no try-every-key fallback.
    const jwks = { keys: [jwkOf(rsa, "rsa-renamed")] };
    expect(validateAccessToken(sign({ kid: "rsa-1" }), opts({ jwks })).reason).toBe("unknown_kid");
  });

  it("validateAccessToken admits an ES256 token signed by a JWKS P-256 key", () => {
    expect(validateAccessToken(sign({ alg: "ES256", kid: "ec-1", keyPair: ec }), opts())).toEqual({ ok: true, sub: "owner-1" });
  });

  it("validateAccessToken admits an array aud containing the resource URL and refuses an absent or non-matching aud", () => {
    expect(validateAccessToken(sign({ payload: { aud: ["x", AUDIENCE] } }), opts()).ok).toBe(true);
    expect(validateAccessToken(sign({ payload: { aud: undefined } }), opts()).reason).toBe("wrong_aud");
    expect(validateAccessToken(sign({ payload: { aud: ["x", "y"] } }), opts()).reason).toBe("wrong_aud");
  });

  it("validateAccessToken refuses a future nbf with not_yet_valid", () => {
    expect(validateAccessToken(sign({ payload: { nbf: NOW + 61 } }), opts()).reason).toBe("not_yet_valid");
    expect(validateAccessToken(sign({ payload: { nbf: NOW + 59 } }), opts()).ok).toBe(true);
  });

  it("validateAccessToken reports the first failing check in reason order", () => {
    expect(validateAccessToken(sign({ keyPair: rsaOther, payload: { iss: "https://evil.example.test/" } }), opts()).reason).toBe("bad_signature");
    expect(validateAccessToken(sign({ payload: { iss: "https://evil.example.test/", aud: "x" } }), opts()).reason).toBe("wrong_iss");
  });

  it("createKeySource caches the JWKS and shares one in-flight fetch", async () => {
    const { impl, calls } = stubFetch({ [JWKS_URL]: JWKS });
    const ks = createKeySource({ issuer: ISSUER, jwksUri: JWKS_URL, fetchImpl: impl });
    const [a, b] = await Promise.all([ks.getKeys(), ks.getKeys()]);
    expect(a).toEqual({ ok: true, jwks: JWKS });
    expect(b).toEqual({ ok: true, jwks: JWKS });
    expect(calls).toHaveLength(1);
    expect(await ks.getKeys()).toEqual({ ok: true, jwks: JWKS });
    expect(calls).toHaveLength(1);
  });

  it("createKeySource refetches at most once per 60 seconds on refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T00:00:00Z"));
    let fail = false;
    const { impl, calls } = stubFetch(() => (fail ? new Error("down") : JWKS));
    const ks = createKeySource({ issuer: ISSUER, jwksUri: JWKS_URL, fetchImpl: impl });
    await ks.getKeys();
    expect(calls).toHaveLength(1);
    // The initial fill does not start the window.
    expect((await ks.getKeys({ refresh: true })).ok).toBe(true);
    expect(calls).toHaveLength(2);
    // Within 60 s of that successful refresh: cache, no fetch.
    vi.setSystemTime(new Date(Date.now() + 59_000));
    expect(await ks.getKeys({ refresh: true })).toEqual({ ok: true, jwks: JWKS });
    expect(calls).toHaveLength(2);
    // Past the window: refetch.
    vi.setSystemTime(new Date(Date.now() + 2_000));
    expect((await ks.getKeys({ refresh: true })).ok).toBe(true);
    expect(calls).toHaveLength(3);
    // A failed refresh (no successful refresh in the preceding 60 s) is ok false and starts no window.
    vi.setSystemTime(new Date(Date.now() + 61_000));
    fail = true;
    expect(await ks.getKeys({ refresh: true })).toEqual({ ok: false, reason: "jwks_fetch_failed" });
    expect(calls).toHaveLength(4);
    expect((await ks.getKeys({ refresh: true })).ok).toBe(false);
    expect(calls).toHaveLength(5);
    // The previously cached set is still served by a plain getKeys, with no fetch.
    expect(await ks.getKeys()).toEqual({ ok: true, jwks: JWKS });
    expect(calls).toHaveLength(5);
  });

  it("createKeySource discovers jwks_uri from RFC 8414 then OIDC metadata", async () => {
    const issuer = "https://idp.example.test/tenant-a";
    const jwksUri = "https://idp.example.test/tenant-a/keys";
    // RFC 8414 document present.
    const one = stubFetch({
      "https://idp.example.test/.well-known/oauth-authorization-server/tenant-a": { issuer, jwks_uri: jwksUri },
      [jwksUri]: JWKS,
    });
    const ks1 = createKeySource({ issuer, fetchImpl: one.impl });
    expect(await ks1.getKeys()).toEqual({ ok: true, jwks: JWKS });
    expect(one.calls).toEqual(["https://idp.example.test/.well-known/oauth-authorization-server/tenant-a", jwksUri]);
    // RFC 8414 non-2xx: fall back to OIDC.
    const two = stubFetch({
      "https://idp.example.test/tenant-a/.well-known/openid-configuration": { issuer, jwks_uri: jwksUri },
      [jwksUri]: JWKS,
    });
    const ks2 = createKeySource({ issuer, fetchImpl: two.impl });
    expect(await ks2.getKeys()).toEqual({ ok: true, jwks: JWKS });
    expect(two.calls).toEqual([
      "https://idp.example.test/.well-known/oauth-authorization-server/tenant-a",
      "https://idp.example.test/tenant-a/.well-known/openid-configuration",
      jwksUri,
    ]);
  });

  it("createKeySource reports discovery failures with fixed reasons", async () => {
    const mismatch = stubFetch({ "https://issuer.example.test/.well-known/oauth-authorization-server": { issuer: "https://other.example.test/", jwks_uri: JWKS_URL } });
    expect(await createKeySource({ issuer: ISSUER, fetchImpl: mismatch.impl }).getKeys()).toEqual({ ok: false, reason: "discovery_issuer_mismatch" });
    const none = stubFetch({});
    expect(await createKeySource({ issuer: ISSUER, fetchImpl: none.impl }).getKeys()).toEqual({ ok: false, reason: "discovery_failed" });
    const httpJwks = stubFetch({ "https://issuer.example.test/.well-known/oauth-authorization-server": { issuer: ISSUER, jwks_uri: "http://issuer.example.test/jwks" } });
    expect(await createKeySource({ issuer: ISSUER, fetchImpl: httpJwks.impl }).getKeys()).toEqual({ ok: false, reason: "discovery_failed" });
  });

  it("createKeySource reports JWKS fetch failures with fixed reasons and never rejects", async () => {
    const run = (route, extra = {}) => createKeySource({ issuer: ISSUER, jwksUri: JWKS_URL, fetchImpl: stubFetch({ [JWKS_URL]: route }).impl, ...extra }).getKeys();
    expect(await run(new Error("network"))).toEqual({ ok: false, reason: "jwks_fetch_failed" });
    expect(await run(new Response("oops", { status: 500 }))).toEqual({ ok: false, reason: "jwks_fetch_failed" });
    // A fetch that honours the abort signal and never answers on its own.
    const hanging = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    expect(await createKeySource({ issuer: ISSUER, jwksUri: JWKS_URL, fetchImpl: hanging, timeoutMs: 50 }).getKeys()).toEqual({ ok: false, reason: "jwks_fetch_failed" });
    expect(await run("not json")).toEqual({ ok: false, reason: "jwks_invalid" });
    expect(await run({ nokeys: [] })).toEqual({ ok: false, reason: "jwks_invalid" });
    expect(await run("x".repeat(64), { maxBytes: 16 })).toEqual({ ok: false, reason: "jwks_fetch_failed" });
    // Key fetches never follow redirects (a redirect would bypass the https-or-loopback check).
    let seenInit = null;
    await createKeySource({ issuer: ISSUER, jwksUri: JWKS_URL, fetchImpl: async (url, init) => { seenInit = init; return new Response(JSON.stringify(JWKS)); } }).getKeys();
    expect(seenInit.redirect).toBe("error");
  });
});
