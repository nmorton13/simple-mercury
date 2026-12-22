# SimpleMercury

SimpleMercury is a single-owner, Simple Bank–inspired envelope budgeting web app running on **Cloudflare Workers + D1 (SQLite)** behind **Cloudflare Access** and backed by read-only **Mercury Bank** data. Virtual envelopes, drag-and-drop allocations, and automated daily or per-paycheck goal drips live in D1; the app never initiates real bank transfers on Mercury.

## Features
- **Safe-to-Spend:** Calculated from Mercury Checking available balance minus positive envelope reserves and any pending sweep to Protected Goals. Pending card swipes count immediately; pending incoming deposits appear separately until settled.
- **Protected Goals & Sweep Tracker:** Create and fund virtual Protected Goals (dragging from Safe-to-Spend or using auto-drips) while keeping Mercury Savings isolated from everyday spending. SimpleMercury automatically calculates the exact amount to sweep from Checking to Savings in Mercury and clears the reminder with zero balance drift once that transfer settles.
- **Drag-and-Drop Envelopes:** Drag from Safe-to-Spend onto any envelope (or between envelopes) on desktop, or tap **Fund** / **Move money** on mobile, to record an atomic integer-cent virtual transfer.
- **Mobile App Experience (PWA):** Includes a mobile bottom navigation bar, bottom-sheet modals, safe-area support, and a web manifest so you can add it to your iPhone or Android Home Screen as a standalone app.
- **Automated Goal Drips:** Fund envelopes by target amount and date (e.g., `$500` in 6 months) or a fixed amount on a daily, weekly, biweekly, semi-monthly (1st and 15th), or monthly cadence via Cloudflare Worker Cron (`0 12 * * *` UTC) or on demand.
- **Activity Feed & Merchant Rules:** Assign Checking transactions to envelopes and click **Remember** so future purchases from that merchant match automatically. Manual assignments are never overwritten by sync.
- **Unified Event Pipeline:** Pull-based `GET /events` sync and push-based `POST /webhooks/mercury` (HMAC-SHA256 verified) feed the same idempotent event handler.

See [ARCHITECTURE.md](ARCHITECTURE.md) for invariants, data-flow diagrams, and the full trust-boundary surface map.

## Prerequisites
- **Node.js 22.13+ (22.x) or 24 LTS** and `npm`
- A **Mercury Bank** account with a **Read-Only** API token (Mercury Dashboard → **Settings → API** → create a Read-Only token; tokens begin with `secret-token:`)
- A **Cloudflare** account with a custom domain zone if you want to deploy behind Cloudflare Access (Cloudflare's free tier covers Workers, D1, Cron Triggers, and single-owner Access)

## Local Quickstart

Clone the repository and install dependencies:

```bash
git clone <your-repo-url> simple-mercury
cd simple-mercury
npm install
```

Create a local `.dev.vars` file from the template (never commit `.dev.vars` or `.env`):

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` and add your read-only Mercury token:

```dotenv
MERCURY_API_TOKEN=secret-token:mercury_production_your_token_here
DEV_AUTH_BYPASS=true
```

Generate Worker types and apply the local D1 migration:

```bash
npm run types
npm run db:migrate:local
```

Run typecheck, unit tests and in-memory SQLite integration tests (no bank access):

```bash
npm run typecheck
npm test
```

Start the local Worker (defaults to `http://localhost:8787`):

```bash
npm run dev
```

Open `http://localhost:8787` and click **Sync Mercury** to pull your Checking and Savings accounts and recent transactions.

## Upgrading an existing installation

1. Take a D1 backup or record a Time Travel recovery point. Confirm `OWNER_EMAIL` or `ALLOWED_EMAILS` is populated and the Access issuer matches `https://<ACCESS_TEAM_DOMAIN>`. Plan a maintenance window: old Workers do not participate in the new revision guard.
2. Apply `migrations/0002_integrity.sql` via the migration command for the intended environment, then update the Worker. Do not run the old Worker against the migrated database. Duplicate primary account roles must be resolved before migration; if an envelope has duplicate schedules only the most recently edited is retained as current. Existing cross-pool automatic assignments are cleared. Check those envelopes after upgrade.
3. Click **Sync Mercury** until the catch-up warning clears. Each pull processes one page of up to 25 events and up to 10 previously recorded pull resources requiring repair. After the last repair batch, one more clean pull is required to confirm balances. A missing referenced transaction stops the batch for review; do not manually advance the cursor. Compare balances and historical assignments with Mercury before relying on the result. Pre-upgrade manual clears were not distinguishable from never-assigned transactions; reapply intentional exceptions if needed.
4. Test a signed delivery and a pull against a staging account before enabling production automation. The automated tests use synthetic Mercury responses, not a live contract. If a rollback is required, restore matching database and application versions together, accounting for any intervening budget edits.

**Sync needed** means the dashboard is withholding Safe-to-Spend. Drips are blocked on sync errors, incomplete catch-up, an unconfirmed Checking movement, or a full sync older than 25 hours. Cron also requires a successful full sync in the same invocation. Webhooks do not renew the full-sync timestamp. A matching update can reconcile the difference; otherwise a stable full sync after five minutes can confirm an unmatched movement (for example, a bank hold). Always check Mercury itself when the two disagree.

## Deploying to Cloudflare

`wrangler.jsonc` stays generic for local development and public Git sharing. Personal production identifiers (your remote D1 `database_id` and custom domain) belong in a gitignored `wrangler.prod.jsonc`.

1. Authenticate Wrangler with your Cloudflare account:

   ```bash
   npx wrangler login
   ```

2. Copy the production config template:

   ```bash
   cp wrangler.prod.example.jsonc wrangler.prod.jsonc
   ```

3. Create the remote D1 database, copy its `database_id` and your custom domain (e.g., `budget.example.com`) into `wrangler.prod.jsonc`, and apply remote migrations:

   ```bash
   npx wrangler d1 create simple-mercury-db
   npm run db:migrate:remote
   ```

   Keep `"workers_dev": false` and `"preview_urls": false` in `wrangler.prod.jsonc` so all traffic goes strictly through your Access-protected custom domain with no `*.workers.dev` exposure.

4. Create two **Cloudflare Access** self-hosted applications (Zero Trust → Access → Applications):
   - **Main app (`budget.example.com`):** Allow policy restricted to your email(s) (one-time code sign-in). Note the generated **Application Audience (AUD) Tag**.
   - **Bypass app (`budget.example.com/health` and `budget.example.com/webhooks/mercury`):** Bypass policy for `Everyone` so health checks and HMAC-signed Mercury webhooks reach the Worker.

5. Deploy the Worker and set production secrets (do **not** set `DEV_AUTH_BYPASS` in production; authentication fails closed whenever `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is configured; `OWNER_EMAIL` or `ALLOWED_EMAILS` accepts a single email or a comma-separated list):

   ```bash
   npm run deploy
   npx wrangler secret put MERCURY_API_TOKEN -c wrangler.prod.jsonc
   npx wrangler secret put ACCESS_TEAM_DOMAIN -c wrangler.prod.jsonc
   npx wrangler secret put ACCESS_AUD -c wrangler.prod.jsonc
   npx wrangler secret put OWNER_EMAIL -c wrangler.prod.jsonc
   ```

6. Register your **Mercury Webhook** (Mercury Dashboard → **Settings → Webhooks**):
   - Destination URL: `https://<your-custom-domain>/webhooks/mercury`
   - Recommended event types: `transaction.created`, `transaction.updated`, `checkingAccount.balance.updated`, `savingsAccount.balance.updated`
   - Copy the signing secret (Mercury displays it once) and store it in Cloudflare:

   ```bash
   npx wrangler secret put MERCURY_WEBHOOK_SECRET -c wrangler.prod.jsonc
   ```

7. Open `https://<your-custom-domain>`, sign in with your Cloudflare Access email code, click **Sync Mercury**, and optionally tap **Add to Home Screen** on your phone.

## License

MIT — see [LICENSE](LICENSE).
