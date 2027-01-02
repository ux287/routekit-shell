// backlog.feat.remote-http-entry-oauth-stable-endpoint
// MCP-spec authorization for the remote HTTP entry, resource-server shape: rks publishes RFC 9728
// protected resource metadata and validates audience-bound access tokens issued by an external
// authorization server. rks never issues credentials here.
//
// Everything here is built on node:crypto and the global fetch; no JWT/JWKS package dependency.
// validateAccessToken is synchronous, does no I/O and never throws. createKeySource's getKeys never
// rejects. Reason codes are fixed lists (TOKEN_REFUSAL_REASONS, KEY_SOURCE_FAILURE_REASONS) so the
// HTTP entry can log a reason without ever logging a token or a configured value.

import { createPublicKey, verify as cryptoVerify } from "node:crypto";

export const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

/** Signature algorithms accepted for access tokens; everything else is refused (alg_refused). */
export const ACCEPTED_ALGS = Object.freeze(["RS256", "ES256"]);

/** The only reason codes validateAccessToken may return, in check order. */
export const TOKEN_REFUSAL_REASONS = Object.freeze([
  "malformed",
  "alg_refused",
  "unknown_kid",
  "bad_signature",
  "wrong_iss",
  "wrong_aud",
  "expired",
  "not_yet_valid",
]);

/** The only reason codes a key-source failure may carry (answered 503, never 401). */
export const KEY_SOURCE_FAILURE_REASONS = Object.freeze([
  "discovery_failed",
  "discovery_issuer_mismatch",
  "jwks_fetch_failed",
  "jwks_invalid",
]);

export const DEFAULT_CLOCK_SKEW_SEC = 60;
export const DEFAULT_KEY_FETCH_TIMEOUT_MS = 5000;
/** A successful refresh refetch suppresses further refresh fetches for this long. */
export const KEY_REFRESH_WINDOW_MS = 60_000;
/** Response size cap for a discovery document or a JWKS. */
export const MAX_KEY_DOCUMENT_BYTES = 1024 * 1024;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost"]);

/** The resource identifier: the stable public origin plus the MCP path. */
export function resourceUrl(publicUrl, mcpPath = "/mcp") {
  return new URL(mcpPath, publicUrl).href;
}

/** RFC 9728 metadata document for this resource. No scopes_supported until the provider's scopes are known. */
export function protectedResourceMetadata({ publicUrl, issuer, mcpPath = "/mcp" }) {
  return {
    resource: resourceUrl(publicUrl, mcpPath),
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
  };
}

/** The WWW-Authenticate value for a 401 from the MCP endpoint. */
export function wwwAuthenticate(publicUrl) {
  return `Bearer resource_metadata="${new URL(PROTECTED_RESOURCE_PATH, publicUrl).href}"`;
}

/** True when value is an https URL, or an http URL whose hostname is 127.0.0.1 or localhost. */
export function isHttpsOrLoopbackUrl(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  let u;
  try { u = new URL(value); } catch { return false; }
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK_HOSTNAMES.has(u.hostname);
}

/** The allowed-subject list from RKS_REMOTE_OAUTH_SUBJECTS: comma separated, trimmed, empties dropped. */
export function parseSubjects(value) {
  return String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * The oauth-mode boot refusal for env, or null. Names causes only, never a configured value.
 * Called from checkBootEnv when RKS_REMOTE_AUTH=oauth.
 */
export function oauthBootRefusal(env) {
  const publicUrl = env.RKS_REMOTE_PUBLIC_URL;
  if (typeof publicUrl !== "string" || publicUrl.trim().length === 0) {
    return { reason: "public_url_missing", message: "RKS_REMOTE_AUTH=oauth requires RKS_REMOTE_PUBLIC_URL, the stable public https origin of the endpoint" };
  }
  let pu;
  try { pu = new URL(publicUrl.trim()); } catch { pu = null; }
  if (!pu) return { reason: "public_url_invalid", message: "RKS_REMOTE_PUBLIC_URL is not a valid URL" };
  if (pu.protocol !== "https:") return { reason: "public_url_not_https", message: "RKS_REMOTE_PUBLIC_URL must be an https URL" };
  if ((pu.pathname !== "/" && pu.pathname !== "") || pu.search || pu.hash) {
    return { reason: "public_url_invalid", message: "RKS_REMOTE_PUBLIC_URL must be an origin only (no path, query or fragment)" };
  }
  const issuer = env.RKS_REMOTE_OAUTH_ISSUER;
  if (typeof issuer !== "string" || issuer.trim().length === 0) {
    return { reason: "oauth_issuer_missing", message: "RKS_REMOTE_AUTH=oauth requires RKS_REMOTE_OAUTH_ISSUER, the external authorization server's issuer URL" };
  }
  let iu;
  try { iu = new URL(issuer.trim()); } catch { iu = null; }
  if (!iu || iu.protocol !== "https:") return { reason: "oauth_issuer_invalid", message: "RKS_REMOTE_OAUTH_ISSUER must be an https URL" };
  if (parseSubjects(env.RKS_REMOTE_OAUTH_SUBJECTS).length === 0) {
    return { reason: "oauth_subjects_missing", message: "RKS_REMOTE_AUTH=oauth requires RKS_REMOTE_OAUTH_SUBJECTS, the comma-separated subject ids allowed in" };
  }
  const jwksUri = env.RKS_REMOTE_OAUTH_JWKS_URI;
  if (typeof jwksUri === "string" && jwksUri.trim().length > 0 && !isHttpsOrLoopbackUrl(jwksUri.trim())) {
    return { reason: "oauth_jwks_uri_invalid", message: "RKS_REMOTE_OAUTH_JWKS_URI must be https, or http on 127.0.0.1 or localhost" };
  }
  return null;
}

/** The parsed oauth configuration from an env that oauthBootRefusal admitted. */
export function readOauthConfig(env) {
  const publicUrl = new URL(env.RKS_REMOTE_PUBLIC_URL.trim()).origin;
  const jwksUri = typeof env.RKS_REMOTE_OAUTH_JWKS_URI === "string" && env.RKS_REMOTE_OAUTH_JWKS_URI.trim()
    ? env.RKS_REMOTE_OAUTH_JWKS_URI.trim()
    : null;
  return {
    publicUrl,
    issuer: env.RKS_REMOTE_OAUTH_ISSUER.trim(),
    subjects: parseSubjects(env.RKS_REMOTE_OAUTH_SUBJECTS),
    jwksUri,
  };
}

const B64URL = /^[A-Za-z0-9_-]*$/;

function decodeJsonSegment(segment) {
  if (typeof segment !== "string" || segment.length === 0 || !B64URL.test(segment)) return null;
  try {
    const value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function keyFitsAlg(jwk, alg) {
  if (alg === "RS256") return jwk.kty === "RSA";
  if (alg === "ES256") return jwk.kty === "EC" && jwk.crv === "P-256";
  return false;
}

/**
 * Validate an access token against a JWKS. Synchronous, no I/O, never throws.
 * Returns { ok: true, sub } or { ok: false, reason }, reason one of TOKEN_REFUSAL_REASONS, checked in
 * that order (first failure wins).
 */
export function validateAccessToken(token, { issuer, audience, jwks, nowSec, clockSkewSec } = {}) {
  try {
    const now = typeof nowSec === "number" ? nowSec : Math.floor(Date.now() / 1000);
    const skew = typeof clockSkewSec === "number" ? clockSkewSec : DEFAULT_CLOCK_SKEW_SEC;
    const refuse = (reason) => ({ ok: false, reason });

    // malformed
    if (typeof token !== "string" || token.length === 0) return refuse("malformed");
    const parts = token.split(".");
    if (parts.length !== 3) return refuse("malformed");
    const [h, p, s] = parts;
    if (!B64URL.test(s)) return refuse("malformed");
    const header = decodeJsonSegment(h);
    const payload = decodeJsonSegment(p);
    if (!header || !payload) return refuse("malformed");
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return refuse("malformed");
    if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf))) return refuse("malformed");
    if (typeof payload.sub !== "string" || payload.sub.length === 0) return refuse("malformed");

    // alg_refused (the alg itself)
    const alg = header.alg;
    if (!ACCEPTED_ALGS.includes(alg)) return refuse("alg_refused");

    // unknown_kid: no fallback that tries every key
    const kid = header.kid;
    if (typeof kid !== "string" || kid.length === 0) return refuse("unknown_kid");
    const keys = jwks && Array.isArray(jwks.keys) ? jwks.keys : [];
    const jwk = keys.find((k) => k && typeof k === "object" && k.kid === kid);
    if (!jwk) return refuse("unknown_kid");

    // alg_refused (the selected key does not fit the alg)
    if (!keyFitsAlg(jwk, alg)) return refuse("alg_refused");

    // bad_signature
    let verified = false;
    try {
      const key = createPublicKey({ key: jwk, format: "jwk" });
      const data = Buffer.from(`${h}.${p}`);
      const sig = Buffer.from(s, "base64url");
      verified = alg === "ES256"
        ? cryptoVerify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig)
        : cryptoVerify("sha256", data, key, sig);
    } catch {
      verified = false;
    }
    if (!verified) return refuse("bad_signature");

    if (payload.iss !== issuer) return refuse("wrong_iss");

    const aud = payload.aud;
    const audOk = typeof aud === "string" ? aud === audience : Array.isArray(aud) && aud.includes(audience);
    if (!audOk) return refuse("wrong_aud");

    if (now >= payload.exp + skew) return refuse("expired");
    if (payload.nbf !== undefined && now + skew < payload.nbf) return refuse("not_yet_valid");

    return { ok: true, sub: payload.sub };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}

/** RFC 8414 section 3.1: insert the well-known segment between the host and any issuer path. */
export function rfc8414MetadataUrl(issuer) {
  const u = new URL(issuer);
  const issuerPath = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  return `${u.origin}/.well-known/oauth-authorization-server${issuerPath}`;
}

/** The OIDC discovery document URL for an issuer. */
export function oidcMetadataUrl(issuer) {
  return `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
}

/**
 * One bounded GET. Resolves { ok: true, text } or { ok: false, fetchFailed: true } on a non-2xx status,
 * a timeout, a network error or an exceeded size cap. Never rejects.
 */
async function boundedGet(fetchImpl, url, timeoutMs, maxBytes) {
  try {
    // redirect: "error": a redirect would skip the https-or-loopback check applied to url.
    const res = await fetchImpl(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!res || !res.ok) return { ok: false };
    const declared = Number(res.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) return { ok: false };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false };
    return { ok: true, text: buf.toString("utf8") };
  } catch {
    return { ok: false };
  }
}

function parseJsonObject(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The issuer's key source. getKeys({ refresh }) resolves { ok: true, jwks } or { ok: false, reason },
 * reason one of KEY_SOURCE_FAILURE_REASONS, and never rejects.
 *   - getKeys() serves the cache once filled and fetches only while it is empty.
 *   - getKeys({ refresh: true }) refetches unless a successful refresh refetch completed less than
 *     KEY_REFRESH_WINDOW_MS ago (then the cache is returned with no fetch). Only successful refresh
 *     refetches start that window; the initial fill does not, and a failed refresh neither starts it
 *     nor replaces the cache. The window is measured with Date.now().
 *   - Concurrent callers share one in-flight fetch.
 * With no jwksUri, jwks_uri is discovered from the RFC 8414 document, then the OIDC document.
 */
export function createKeySource({ issuer, jwksUri = null, fetchImpl = fetch, timeoutMs = DEFAULT_KEY_FETCH_TIMEOUT_MS, maxBytes = MAX_KEY_DOCUMENT_BYTES } = {}) {
  let cache = null;
  let inflight = null;
  let lastRefreshOkAt = null;
  let resolvedJwksUri = jwksUri;

  const discover = async () => {
    let doc = null;
    for (const url of [rfc8414MetadataUrl(issuer), oidcMetadataUrl(issuer)]) {
      const r = await boundedGet(fetchImpl, url, timeoutMs, maxBytes);
      if (!r.ok) continue;
      doc = parseJsonObject(r.text);
      if (doc) break;
    }
    if (!doc) return { ok: false, reason: "discovery_failed" };
    if (doc.issuer !== issuer) return { ok: false, reason: "discovery_issuer_mismatch" };
    if (!isHttpsOrLoopbackUrl(doc.jwks_uri)) return { ok: false, reason: "discovery_failed" };
    return { ok: true, jwksUri: doc.jwks_uri };
  };

  const load = async () => {
    if (!resolvedJwksUri) {
      const d = await discover();
      if (!d.ok) return d;
      resolvedJwksUri = d.jwksUri;
    }
    const r = await boundedGet(fetchImpl, resolvedJwksUri, timeoutMs, maxBytes);
    if (!r.ok) return { ok: false, reason: "jwks_fetch_failed" };
    const jwks = parseJsonObject(r.text);
    if (!jwks || !Array.isArray(jwks.keys)) return { ok: false, reason: "jwks_invalid" };
    return { ok: true, jwks };
  };

  const start = (isRefresh) => {
    const p = load().then((result) => {
      if (result.ok) {
        cache = result.jwks;
        if (isRefresh) lastRefreshOkAt = Date.now();
      }
      return result;
    }, () => ({ ok: false, reason: "jwks_fetch_failed" })).finally(() => {
      if (inflight === p) inflight = null;
    });
    inflight = p;
    return p;
  };

  const getKeys = async ({ refresh = false } = {}) => {
    if (inflight) return inflight;
    if (!refresh) {
      if (cache) return { ok: true, jwks: cache };
      return start(false);
    }
    if (cache && lastRefreshOkAt !== null && Date.now() - lastRefreshOkAt < KEY_REFRESH_WINDOW_MS) {
      return { ok: true, jwks: cache };
    }
    return start(true);
  };

  return { getKeys };
}
