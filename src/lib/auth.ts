export interface AuthEnv {
  DEV_AUTH_BYPASS?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  OWNER_EMAIL?: string;
  ALLOWED_EMAILS?: string;
}

export interface AuthResult {
  ok: boolean;
  status: number;
  email?: string;
  mode?: "dev_bypass" | "cloudflare_access";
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

/**
 * Verifies Cloudflare Access JWT on UI and /api/* requests.
 * Fails closed whenever ACCESS_TEAM_DOMAIN or ACCESS_AUD is configured.
 * Local dev bypass is allowed ONLY when DEV_AUTH_BYPASS === 'true' AND no Access config is present.
 */
export async function authorizeRequest(request: Request, env: AuthEnv): Promise<AuthResult> {
  const hasAccessConfig = Boolean(env.ACCESS_TEAM_DOMAIN?.trim() || env.ACCESS_AUD?.trim());

  if (!hasAccessConfig) {
    if (
      env.DEV_AUTH_BYPASS === "true" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(new URL(request.url).hostname)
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

    const allowedRaw = [env.OWNER_EMAIL, env.ALLOWED_EMAILS].filter(Boolean).join(",");
    const allowedEmails = new Set(
      allowedRaw
        .split(",")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    );
    const tokenEmail = payload.email?.trim().toLowerCase();
    if (!tokenEmail || !allowedEmails.has(tokenEmail)) {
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

/**
 * Verifies Mercury webhook HMAC-SHA256 signatures using Web Crypto constant-time verify.
 * Supports both `t=<ts>,v1=<hex>` and raw `<hex>` / `sha256=<hex>` header formats.
 */
export async function verifyMercuryWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;

  let timestamp: string | null = null;
  let hexSig: string | null = null;

  if (signatureHeader.includes("v1=")) {
    for (const part of signatureHeader.split(",")) {
      const [k, v] = part.split("=", 2).map((s) => s.trim());
      if (k === "t" && v) timestamp = v;
      if (k === "v1" && v) hexSig = v;
    }
  } else {
    hexSig = signatureHeader.replace(/^sha256=/i, "").trim();
  }

  if (
    signatureHeader.includes("v1=") &&
    (!timestamp ||
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
  )
    return false;
  if (!hexSig || hexSig.length !== 64) return false;
  const sigBytes = hexToBytes(hexSig);
  if (!sigBytes) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  const signedPayload = timestamp ? `${timestamp}.${rawBody}` : rawBody;
  const payloadBytes = new TextEncoder().encode(signedPayload);
  return crypto.subtle.verify("HMAC", key, sigBytes, payloadBytes);
}
