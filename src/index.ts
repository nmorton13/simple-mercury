import { authorizeRequest, verifyMercuryWebhookSignature } from "./lib/auth.ts";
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
  runDueDripsInDb,
  updateEnvelope,
  upsertDripSchedule,
} from "./lib/db.ts";
import { createMercuryClient } from "./lib/mercury.ts";
import { applyMercuryEvent, runFullSync } from "./lib/sync.ts";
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

async function readJsonBody<T>(request: Request): Promise<T> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength && Number(contentLength) > 1_000_000) {
    throw new Error("Request body too large.");
  }
  return (await request.json()) as T;
}

async function handleApi(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  try {
    if (method === "GET" && path === "/api/dashboard") {
      const data = await getDashboardData(env.DB);
      return jsonResponse(data);
    }

    if (method === "POST" && path === "/api/sync") {
      if (!env.MERCURY_API_TOKEN) {
        return jsonResponse({ error: "MERCURY_API_TOKEN is not configured." }, 500);
      }
      const client = createMercuryClient(env.MERCURY_API_TOKEN, env.MERCURY_API_BASE);
      const result = await runFullSync(env.DB, client);
      const dashboard = await getDashboardData(env.DB);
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
        initial_amount_cents?: number;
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
      }>(request);
      const result = await executeVirtualTransfer(env.DB, body);
      return jsonResponse({ ok: true, ...result }, 201);
    }

    if (method === "GET" && path === "/api/transactions") {
      const limitParam = url.searchParams.get("limit");
      const transactions = await listTransactions(env.DB, {
        envelopeId: url.searchParams.get("envelope_id"),
        accountRole: url.searchParams.get("account_role"),
        search: url.searchParams.get("search"),
        limit: limitParam ? Number.parseInt(limitParam, 10) : undefined,
      });
      return jsonResponse({ transactions });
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
      const body = request.headers.get("Content-Length")
        ? await readJsonBody<{ as_of_date?: string }>(request).catch(() => ({}))
        : {};
      const result = await runDueDripsInDb(
        env.DB,
        "as_of_date" in body && typeof body.as_of_date === "string" ? body.as_of_date : undefined,
      );
      return jsonResponse({ ok: true, ...result });
    }

    const schedMatch = path.match(/^\/api\/schedules\/([^/]+)$/);
    if (method === "DELETE" && schedMatch && schedMatch[1]) {
      await deleteDripSchedule(env.DB, decodeURIComponent(schedMatch[1]));
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "Not found" }, 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Request failed";
    console.error(JSON.stringify({ event: "api_error", path, method, message }));
    return jsonResponse({ error: message }, 400);
  }
}

async function handleMercuryWebhook(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const rawBody = await request.text();
  const signature =
    request.headers.get("Mercury-Signature") ??
    request.headers.get("X-Mercury-Signature") ??
    request.headers.get("X-Signature");

  const valid = await verifyMercuryWebhookSignature(
    rawBody,
    signature,
    env.MERCURY_WEBHOOK_SECRET,
  );
  if (!valid) {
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

  if (!event.id || !event.resourceType || !event.resourceId) {
    return jsonResponse({ error: "Missing required event fields" }, 400);
  }

  const client = createMercuryClient(env.MERCURY_API_TOKEN, env.MERCURY_API_BASE);
  const result = await applyMercuryEvent(env.DB, client, event, "webhook");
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
      return withSecurityHeaders(new Response(auth.error ?? "Unauthorized", { status: auth.status }));
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url);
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
        if (env.MERCURY_API_TOKEN) {
          try {
            const client = createMercuryClient(env.MERCURY_API_TOKEN, env.MERCURY_API_BASE);
            const syncRes = await runFullSync(env.DB, client);
            console.log(JSON.stringify({ event: "cron_sync_complete", ...syncRes }));
          } catch (err) {
            console.error(
              JSON.stringify({
                event: "cron_sync_failed",
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        }
        const dripRes = await runDueDripsInDb(env.DB);
        console.log(JSON.stringify({ event: "cron_drips_complete", ...dripRes }));
      })(),
    );
  },
} satisfies ExportedHandler<WorkerEnv>;
