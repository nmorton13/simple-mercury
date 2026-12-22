export interface AuthEnv {
  DEV_AUTH_BYPASS?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  OWNER_EMAIL?: string;
  ALLOWED_EMAILS?: string;
  /** Self-hosting behind `tailscale serve`: this computer's name, e.g. my-mac.tail1234.ts.net. */
  TAILSCALE_HOST?: string;
}

export interface AuthResult {
  ok: boolean;
  status: number;
  email?: string;
  mode?: "dev_bypass" | "cloudflare_access" | "tailscale";
  error?: string;
}

interface JwkKey extends JsonWebKey {
  kid?: string;
  alg?: string;
}

interface JwksPayload {
  keys?: JwkKey[];
}

const jwksCache = new Map<string, { fetchedAt: number; keys: JwkKey[]; missedAt?: number }>();
const JWKS_TTL_MS = 5 * 60 * 1000;

function base64UrlToUint8Array(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtPart<T>(part: string): T {
  const bytes = base64UrlToUint8Array(part);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

async function fetchJwks(teamDomain: string, kid: string): Promise<JwkKey[]> {
  const cleanDomain = teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const cached = jwksCache.get(cleanDomain);
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) {
    if (cached.keys.some((k) => k.kid === kid)) return cached.keys;
    // Throttle by issuer, not by caller-supplied key ID, including fetch failures.
    if (cached.missedAt !== undefined && Date.now() - cached.missedAt < 30_000) return cached.keys;
    cached.missedAt = Date.now();
  }
  const res = await fetch(`https://${cleanDomain}/cdn-cgi/access/certs`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Cloudflare Access certs (${res.status})`);
  }
  const payload = (await res.json()) as JwksPayload;
  const keys = payload.keys ?? [];
  if (!Array.isArray(keys) || !keys.length) throw new Error("Empty Access keyset");
  jwksCache.set(cleanDomain, { fetchedAt: Date.now(), keys, missedAt: cached?.missedAt });
  return keys;
}

function allowedEmails(env: AuthEnv): Set<string> {
  return new Set(
    [env.OWNER_EMAIL, env.ALLOWED_EMAILS]
      .filter(Boolean)
      .join(",")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * A tunnel or proxy on this computer can forward a remote visitor who claims to be asking for
 * "localhost". Those requests carry forwarding headers, so they never get the local bypass.
 */
function cameThroughProxy(request: Request): boolean {
  return ["X-Forwarded-For", "X-Forwarded-Host", "Forwarded", "Tailscale-User-Login"].some((name) =>
    request.headers.has(name),
  );
}

/**
 * Tailscale Serve replaces any Tailscale-User-Login a visitor sends with their real login, and
 * leaves it off for Funnel (public) visitors. It isn't signed, so this is only safe while the app
 * listens on this computer alone and Serve is the only way in.
 */
function authorizeTailscale(request: Request, env: AuthEnv): AuthResult {
  const login = request.headers.get("Tailscale-User-Login")?.trim().toLowerCase();
  if (!login) return { ok: false, status: 401, error: "Unauthorized" };
  if (!allowedEmails(env).has(login)) return { ok: false, status: 403, error: "Forbidden" };
  return { ok: true, status: 200, email: login, mode: "tailscale" };
}

/**
 * Verifies Cloudflare Access JWT on UI and /api/* requests.
 * Fails closed whenever ACCESS_TEAM_DOMAIN or ACCESS_AUD is configured.
 * Without Access config, two local options exist:
 * - Tailscale Serve, when TAILSCALE_HOST is set: see authorizeTailscale.
 * - DEV_AUTH_BYPASS === 'true', for requests made directly on this computer.
 */
export async function authorizeRequest(request: Request, env: AuthEnv): Promise<AuthResult> {
  const hasAccessConfig = Boolean(env.ACCESS_TEAM_DOMAIN?.trim() || env.ACCESS_AUD?.trim());

  if (!hasAccessConfig) {
    const hostname = new URL(request.url).hostname.toLowerCase();
    const tailscaleHost = env.TAILSCALE_HOST?.trim().toLowerCase().replace(/\.$/, "");
    if (tailscaleHost && hostname === tailscaleHost) return authorizeTailscale(request, env);
    if (
      env.DEV_AUTH_BYPASS === "true" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(hostname) &&
      !cameThroughProxy(request)
    ) {
      return { ok: true, status: 200, email: env.OWNER_EMAIL || "local-dev", mode: "dev_bypass" };
    }
    return {
      ok: false,
      status: 401,
      error: "Authentication is not configured.",
    };
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  const expectedAud = env.ACCESS_AUD?.trim();
  if (!teamDomain || !expectedAud) {
    return {
      ok: false,
      status: 500,
      error: "Incomplete Cloudflare Access configuration.",
    };
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
  if (!token) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  try {
    const header = decodeJwtPart<{ kid?: string; alg?: string }>(headerPart);
    const payload = decodeJwtPart<{
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
      email?: string;
    }>(payloadPart);

    const issuer = `https://${teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
    if (payload.iss !== issuer || header.alg !== "RS256") {
      return { ok: false, status: 401, error: "Unauthorized" };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp <= nowSec) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }
    if (payload.nbf && payload.nbf > nowSec + 60) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }

    const audList = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
    if (!audList.includes(expectedAud)) {
      return { ok: false, status: 403, error: "Forbidden" };
    }

    if (typeof header.kid !== "string" || !header.kid)
      return { ok: false, status: 401, error: "Unauthorized" };
    const keys = await fetchJwks(teamDomain, header.kid);
    const matchingKey = keys.find((k) => k.kid === header.kid);
    if (!matchingKey) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }

    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      matchingKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );

    const data = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    const signature = base64UrlToUint8Array(signaturePart);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signature, data);
    if (!valid) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }

    const tokenEmail = payload.email?.trim().toLowerCase();
    if (!tokenEmail || !allowedEmails(env).has(tokenEmail)) {
      return { ok: false, status: 403, error: "Forbidden" };
    }

    return { ok: true, status: 200, email: tokenEmail, mode: "cloudflare_access" };
  } catch {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    return null;
  }
  const bytes = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < clean.length; i += 2) {
    bytes[i / 2] = parseInt(clean.slice(i, i + 2), 16);
  }
  return bytes;
}

export interface WebhookVerifyDetails {
  valid: boolean;
  reason: string;
  hasTimestamp?: boolean;
  timestampLen?: number;
  timestampSkewSec?: number;
  sigLen?: number;
  sigIsHex?: boolean;
}

/**
 * Verifies Mercury webhook HMAC-SHA256 signatures using Web Crypto constant-time verify.
 * Supports both `t=<ts>,v1=<hex>` and raw `<hex>` / `sha256=<hex>` header formats.
 */
export async function verifyMercuryWebhookSignatureDetailed(
  rawBody: string,
  signatureHeader: string | null,
  secret: string | undefined,
): Promise<WebhookVerifyDetails> {
  const cleanSecret = secret?.trim();
  if (!cleanSecret) return { valid: false, reason: "missing_secret" };
  if (!signatureHeader) return { valid: false, reason: "missing_header" };

  let timestamp: string | null = null;
  let sigValue: string | null = null;

  if (signatureHeader.includes("v1=")) {
    for (const part of signatureHeader.split(",")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === "t" && v) timestamp = v;
      if (k === "v1" && v) sigValue = v;
    }
  } else {
    sigValue = signatureHeader.replace(/^sha256=/i, "").trim();
  }

  const tsLen = timestamp ? timestamp.length : 0;
  const tsNum = timestamp && /^\d+$/.test(timestamp) ? Number(timestamp) : NaN;
  const tsSec = tsLen === 13 ? Math.floor(tsNum / 1000) : tsNum;
  const skewSec = Number.isFinite(tsSec) ? Math.round(Date.now() / 1000 - tsSec) : undefined;

  if (
    signatureHeader.includes("v1=") &&
    (!timestamp || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
  ) {
    return {
      valid: false,
      reason: "timestamp_invalid",
      hasTimestamp: Boolean(timestamp),
      timestampLen: tsLen,
      timestampSkewSec: skewSec,
      sigLen: sigValue?.length ?? 0,
      sigIsHex: sigValue ? /^[0-9a-f]+$/i.test(sigValue) : false,
    };
  }

  const sigIsHex = sigValue ? /^[0-9a-f]+$/i.test(sigValue) : false;
  if (!sigValue || sigValue.length !== 64 || !sigIsHex) {
    return {
      valid: false,
      reason: "sig_format_invalid",
      hasTimestamp: Boolean(timestamp),
      timestampLen: tsLen,
      timestampSkewSec: skewSec,
      sigLen: sigValue?.length ?? 0,
      sigIsHex,
    };
  }
  const sigBytes = hexToBytes(sigValue);
  if (!sigBytes) {
    return { valid: false, reason: "hex_decode_failed", sigLen: sigValue.length, sigIsHex };
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(cleanSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  const signedPayload = timestamp ? `${timestamp}.${rawBody}` : rawBody;
  const payloadBytes = new TextEncoder().encode(signedPayload);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, payloadBytes);
  return {
    valid,
    reason: valid ? "ok" : "hmac_mismatch",
    hasTimestamp: Boolean(timestamp),
    timestampLen: tsLen,
    timestampSkewSec: skewSec,
    sigLen: sigValue.length,
    sigIsHex,
  };
}

export async function verifyMercuryWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string | undefined,
): Promise<boolean> {
  const res = await verifyMercuryWebhookSignatureDetailed(rawBody, signatureHeader, secret);
  return res.valid;
}
