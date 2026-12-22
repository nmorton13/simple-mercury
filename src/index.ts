import { boundedBody, InputError, readJsonBody } from "./lib/validation.ts";
import { isConflict } from "./lib/revision.ts";
import { authorizeRequest, verifyMercuryWebhookSignatureDetailed } from "./lib/auth.ts";
import type { AuthResult } from "./lib/auth.ts";
import {
  archiveEnvelope,
  assignTransactionEnvelope,
  createEnvelope,
  createMerchantRule,
  deleteDripSchedule,
  deleteMerchantRule,
  executeVirtualTransfer,
  getDashboardData,
  listMerchantRules,
  listSchedules,
  listTransactions,
  summarizeTransactions,
  runDueDripsInDb,
  updateEnvelope,
  upsertDripSchedule,
} from "./lib/db.ts";
import { createMercuryClient } from "./lib/mercury.ts";
import { applyMercuryEvent, runFullSync, validEvent } from "./lib/sync.ts";
import type {
  AccountRole,
  DripCadence,
  DripMode,
  EnvelopeKind,
  MercuryApiEvent,
  RuleMatchType,
} from "./lib/types.ts";

export interface WorkerEnv extends Env {
  MERCURY_WEBHOOK_SECRET?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  OWNER_EMAIL?: string;
  ALLOWED_EMAILS?: string;
  TAILSCALE_HOST?: string;
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return withSecurityHeaders(
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }),
  );
}

// Keep stale internal numbers for reconciliation and the historical breakdown,
// but never publish a stale amount as available spending money.
async function dashboardResponse(db: D1Database) {
  const data = await getDashboardData(db);
  if (data.sync.fresh) return data;
  return { ...data, safe_to_spend: { ...data.safe_to_spend, safe_to_spend_cents: null } };
}

async function handleApi(
  request: Request,
  env: WorkerEnv,
  url: URL,
  authMode?: AuthResult["mode"],
): Promise<Response> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // Tailscale Serve terminates HTTPS and forwards over local HTTP, so the browser's Origin is
  // https:// while url.origin is http://. `wrangler dev` rewrites that Origin to http:// itself,
  // so both forms of this host are ours.
  const ownOrigins = [url.origin];
  if (authMode === "tailscale") ownOrigins.push(`https://${url.host}`);
  const origin = request.headers.get("Origin");
  if (
    method !== "GET" &&
    ((origin && !ownOrigins.includes(origin)) || request.headers.get("Sec-Fetch-Site") === "cross-site")
  ) {
    return jsonResponse({ error: "Forbidden" }, 403);
  }
  try {
    if (method === "GET" && path === "/api/dashboard") {
      const data = await dashboardResponse(env.DB);
      return jsonResponse(data);
    }

    if (method === "POST" && path === "/api/sync") {
      if (!env.MERCURY_API_TOKEN) {
        return jsonResponse({ error: "MERCURY_API_TOKEN is not configured." }, 500);
      }
      const client = createMercuryClient(env.MERCURY_API_TOKEN, env.MERCURY_API_BASE);
      const result = await runFullSync(env.DB, client);
      const dashboard = await dashboardResponse(env.DB);
      return jsonResponse({ ok: true, sync: result, dashboard });
    }

    if (method === "POST" && path === "/api/envelopes") {
      const body = await readJsonBody<{
        name: string;
        account_role?: AccountRole;
        kind?: EnvelopeKind;
        color?: string;
        target_cents?: number | null;
        target_date?: string | null;
        due_day?: number | null;
        initial_amount_cents?: number;
        request_id?: string;
      }>(request);
      const created = await createEnvelope(env.DB, body);
      return jsonResponse({ ok: true, id: created.id }, 201);
    }

    const envMatch = path.match(/^\/api\/envelopes\/([^/]+)$/);
    if (envMatch && envMatch[1]) {
      const id = decodeURIComponent(envMatch[1]);
      if (method === "PATCH") {
        const body = await readJsonBody<{
          name?: string;
          kind?: EnvelopeKind;
          color?: string;
          target_cents?: number | null;
          target_date?: string | null;
          due_day?: number | null;
        }>(request);
        const updated = await updateEnvelope(env.DB, id, body);
        if (!updated) return jsonResponse({ error: "Envelope not found." }, 404);
        return jsonResponse({ ok: true });
      }
      if (method === "DELETE") {
        const archived = await archiveEnvelope(env.DB, id);
        if (!archived) return jsonResponse({ error: "Envelope not found." }, 404);
        return jsonResponse({ ok: true });
      }
    }

    if (method === "POST" && path === "/api/transfers") {
      const body = await readJsonBody<{
        from_id: string;
        to_id: string;
        amount_cents: number;
        note?: string;
        request_id?: string;
      }>(request);
      const result = await executeVirtualTransfer(env.DB, body);
      return jsonResponse({ ok: true, ...result }, 201);
    }

    if (method === "GET" && path === "/api/transactions") {
      const limitParam = url.searchParams.get("limit");
      const before = url.searchParams.get("before");
      const beforeId = url.searchParams.get("before_id");
      if (!!before !== !!beforeId || (limitParam !== null && !/^[1-9]\d{0,2}$/.test(limitParam)))
        throw new InputError("Invalid page parameters.");
      const since = url.searchParams.get("since");
      const until = url.searchParams.get("until");
      const direction = url.searchParams.get("direction");
      const validTime = (v: string | null) =>
        v === null || (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) && !Number.isNaN(Date.parse(v)));
      if (!validTime(since) || !validTime(until) || ![null, "in", "out"].includes(direction))
        throw new InputError("Invalid filter.");
      const filters = {
        envelopeId: url.searchParams.get("envelope_id"),
        accountRole: url.searchParams.get("account_role"),
        search: url.searchParams.get("search"),
        since,
        until,
        direction,
        needsGoal: url.searchParams.get("needs_goal") === "1",
      };
      const [transactions, summary] = await Promise.all([
        listTransactions(env.DB, {
          ...filters,
          before,
          beforeId,
          limit: limitParam ? Number.parseInt(limitParam, 10) : undefined,
        }),
        url.searchParams.get("summary") === "1" ? summarizeTransactions(env.DB, filters) : undefined,
      ]);
      return jsonResponse({ transactions, summary });
    }

    const txnEnvMatch = path.match(/^\/api\/transactions\/([^/]+)\/envelope$/);
    if (method === "PATCH" && txnEnvMatch && txnEnvMatch[1]) {
      const txnId = decodeURIComponent(txnEnvMatch[1]);
      const body = await readJsonBody<{
        envelope_id: string | null;
        remember_rule?: boolean;
        apply_to_existing?: boolean;
      }>(request);
      const result = await assignTransactionEnvelope(env.DB, txnId, body);
      return jsonResponse({ ok: true, ...result });
    }

    if (method === "GET" && path === "/api/rules") {
      const rules = await listMerchantRules(env.DB);
      return jsonResponse({ rules });
    }

    if (method === "POST" && path === "/api/rules") {
      const body = await readJsonBody<{
        envelope_id: string;
        match_type: RuleMatchType;
        match_value: string;
        priority?: number;
      }>(request);
      const created = await createMerchantRule(env.DB, body);
      return jsonResponse({ ok: true, id: created.id }, 201);
    }

    const ruleMatch = path.match(/^\/api\/rules\/([^/]+)$/);
    if (method === "DELETE" && ruleMatch && ruleMatch[1]) {
      await deleteMerchantRule(env.DB, decodeURIComponent(ruleMatch[1]));
      return jsonResponse({ ok: true });
    }

    if (method === "GET" && path === "/api/schedules") {
      const schedules = await listSchedules(env.DB);
      return jsonResponse({ schedules });
    }

    if (method === "POST" && path === "/api/schedules") {
      const body = await readJsonBody<{
        envelope_id: string;
        cadence: DripCadence;
        mode: DripMode;
        amount_cents?: number | null;
        target_cents?: number | null;
        target_date?: string | null;
        anchor_date?: string;
        active?: boolean;
        stop_at_target?: boolean;
      }>(request);
      const result = await upsertDripSchedule(env.DB, body);
      return jsonResponse({ ok: true, id: result.id }, 201);
    }

    if (method === "POST" && path === "/api/schedules/run") {
      if (request.body) await readJsonBody(request);
      const result = await runDueDripsInDb(env.DB);
      return jsonResponse({ ok: true, ...result });
    }

    const schedMatch = path.match(/^\/api\/schedules\/([^/]+)$/);
    if (method === "DELETE" && schedMatch && schedMatch[1]) {
      await deleteDripSchedule(env.DB, decodeURIComponent(schedMatch[1]));
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "Not found" }, 404);
  } catch (err) {
    if (err instanceof InputError) return jsonResponse({ error: err.message }, 400);
    if (isConflict(err)) return jsonResponse({ error: "Budget changed. Refresh and retry." }, 409);
    console.error(JSON.stringify({ event: "api_error", method }));
    return jsonResponse(
      {
        error:
          path === "/api/sync"
            ? "Mercury sync failed. Balances may be stale."
            : "Request failed. Please retry.",
      },
      500,
    );
  }
}

async function handleMercuryWebhook(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const rawBody = await boundedBody(request).catch(() => null);
  if (rawBody === null) return jsonResponse({ error: "Invalid webhook body" }, 400);
  const signature =
    request.headers.get("Mercury-Signature") ??
    request.headers.get("X-Mercury-Signature") ??
    request.headers.get("X-Signature");

  // Mercury's "Verify endpoint" sends an empty unsigned POST reachability ping (0 bytes, no signature).
  // Acknowledge with 200 without touching D1 or Mercury; any non-empty payload still requires valid HMAC.
  if (rawBody.length === 0 && !signature) {
    console.log(JSON.stringify({ event: "webhook_verify_ping" }));
    return jsonResponse({ ok: true, verified: true });
  }

  const sigCheck = await verifyMercuryWebhookSignatureDetailed(
    rawBody,
    signature,
    env.MERCURY_WEBHOOK_SECRET,
  );
  if (!sigCheck.valid) {
    const headerNames: string[] = [];
    request.headers.forEach((_v, k) => {
      if (!k.startsWith("cf-") && k !== "cookie" && k !== "authorization") {
        headerNames.push(k);
      }
    });
    console.warn(
      JSON.stringify({
        event: "webhook_rejected",
        reason: sigCheck.reason,
        hasTimestamp: sigCheck.hasTimestamp,
        timestampLen: sigCheck.timestampLen,
        timestampSkewSec: sigCheck.timestampSkewSec,
        sigLen: sigCheck.sigLen,
        sigIsHex: sigCheck.sigIsHex,
        bodyLen: rawBody.length,
        headerNames,
      }),
    );
    return jsonResponse({ error: "Invalid webhook signature" }, 401);
  }

  if (!env.MERCURY_API_TOKEN) {
    return jsonResponse({ error: "MERCURY_API_TOKEN is not configured" }, 500);
  }

  let event: MercuryApiEvent;
  try {
    event = JSON.parse(rawBody) as MercuryApiEvent;
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  if (!validEvent(event)) {
    return jsonResponse({ error: "Missing required event fields" }, 400);
  }

  const client = createMercuryClient(env.MERCURY_API_TOKEN, env.MERCURY_API_BASE);
  const result = await applyMercuryEvent(env.DB, client, event, "webhook").catch(() => null);
  if (!result) return jsonResponse({ error: "Reconciliation unavailable" }, 503);
  console.log(
    JSON.stringify({
      event: "webhook_processed",
      eventId: event.id,
      resourceType: event.resourceType,
      deduplicated: result.deduplicated,
    }),
  );
  return jsonResponse({ ok: true, ...result });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "simple-mercury" });
    }

    if (url.pathname === "/webhooks/mercury") {
      return handleMercuryWebhook(request, env);
    }

    const auth = await authorizeRequest(request, env);
    if (!auth.ok) {
      if (url.pathname.startsWith("/api/")) {
        return jsonResponse({ error: auth.error ?? "Unauthorized" }, auth.status);
      }
      return withSecurityHeaders(
        new Response(auth.error ?? "Unauthorized", { status: auth.status }),
      );
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url, auth.mode);
    }

    const assetResponse = await env.ASSETS.fetch(request);
    return withSecurityHeaders(assetResponse);
  },

  async scheduled(
    _controller: ScheduledController,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        if (!env.MERCURY_API_TOKEN) return;
        try {
          const client = createMercuryClient(env.MERCURY_API_TOKEN, env.MERCURY_API_BASE);
          const syncRes = await runFullSync(env.DB, client);
          console.log(JSON.stringify({ event: "cron_sync_complete", ...syncRes }));
          if (!syncRes.complete) return;
        } catch {
          console.error("cron_sync_failed");
          return;
        }
        const dripRes = await runDueDripsInDb(env.DB);
        console.log(JSON.stringify({ event: "cron_drips_complete", ...dripRes }));
      })(),
    );
  },
} satisfies ExportedHandler<WorkerEnv>;
