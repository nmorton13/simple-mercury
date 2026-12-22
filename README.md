# SimpleMercury

SimpleMercury is a single-owner, Simple Bank–inspired envelope budgeting web app that runs on **Cloudflare Workers + D1 (SQLite)** behind **Cloudflare Access** and reads balances and transactions from the **Mercury Bank API**. Virtual envelopes, drag-and-drop allocations, and automated daily or per-paycheck goal drips live in D1; the app is strictly read-only against Mercury and never initiates bank transfers.

## Features
- **Safe-to-Spend:** Computed from your Mercury Checking available balance minus positive envelope reserves (`Checking Available - SUM(MAX(0, envelope_balance))`). Pending card swipes count immediately; uncleared incoming deposits appear separately as pending until settled.
- **Protected Goals:** Mercury Savings is displayed in its own isolated pocket outside Checking Safe-to-Spend and everyday envelopes.
- **Drag-and-Drop Envelopes:** Drag from Safe-to-Spend onto any envelope (or between envelopes) to open the transfer prompt and record an atomic integer-cent ledger entry.
- **Automated Goal Drips:** Fund an envelope by target amount and date (e.g., `$500` in 6 months) or a fixed amount on a daily, weekly, biweekly, semi-monthly (1st and 15th), or monthly schedule. Runs idempotently via Cloudflare Worker Cron (`0 12 * * *` UTC) or on demand.
- **Activity Feed & Merchant Rules:** Assign any Checking transaction to an envelope and click **Remember** to auto-match future transactions from that merchant. Manual assignments are never overwritten by sync.
- **Unified Event Pipeline:** Pull-based `GET /events` sync and push-based `POST /webhooks/mercury` (HMAC-SHA256 verified) feed the same idempotent event handler.

See [ARCHITECTURE.md](ARCHITECTURE.md) for invariants, data-flow diagrams, and the full trust-boundary surface map.

## Prerequisites
- **Node.js 20+** and `npm`
- A **Mercury Bank** account with a **Read-Only** API token (Mercury Dashboard → **Settings → API** → create a Read-Only token; tokens begin with `secret-token:`)
- A **Cloudflare** account (free tier supports Workers, D1, Cron Triggers, and Cloudflare Access for single-owner use) for Milestone 4 deployment

## Local Quickstart

Clone the repository and enter the directory:

```bash
git clone <your-repo-url> simple-mercury
cd simple-mercury
npm install
```

Create a local `.dev.vars` file from the template and paste your read-only Mercury token (never commit `.dev.vars` or `.env`):

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` so it contains:

```dotenv
MERCURY_API_TOKEN=secret-token:mercury_production_your_token_here
DEV_AUTH_BYPASS=true
```

Generate Worker binding types and apply the local D1 SQLite migration:

```bash
npm run types
npm run db:migrate:local
```

Verify the typecheck and unit test suite:

```bash
npm run typecheck
npm test
```

Start the local Worker (defaults to `http://localhost:8787`):

```bash
npm run dev
```

Open `http://localhost:8787` in your browser and click **Sync Mercury** in the top bar to pull your Checking and Savings accounts and recent transactions.

## Deploying to Cloudflare

1. Authenticate Wrangler with your Cloudflare account:

   ```bash
   npx wrangler login
   ```

2. Create the remote D1 database (the database name `simple-mercury-db` must match `wrangler.jsonc`), copy the returned `database_id` into `wrangler.jsonc`, and apply migrations:

   ```bash
   npx wrangler d1 create simple-mercury-db
   npm run db:migrate:remote
   ```

3. Set production Worker secrets (do **not** set `DEV_AUTH_BYPASS` in production; authentication fails closed whenever `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is configured):

   ```bash
   npx wrangler secret put MERCURY_API_TOKEN
   npx wrangler secret put ACCESS_TEAM_DOMAIN
   npx wrangler secret put ACCESS_AUD
   npx wrangler secret put OWNER_EMAIL
   ```

4. Deploy the Worker:

   ```bash
   npm run deploy
   ```

5. Configure **Cloudflare Access** (Zero Trust → Access → Applications):
   - Protect your deployed Worker domain (`/` and `/api/*`) with an email one-time code policy restricted to `OWNER_EMAIL`.
   - Add **Bypass** policies for `/health` and `/webhooks/mercury` (the Worker verifies Mercury's HMAC-SHA256 signature directly on `/webhooks/mercury`).

6. Register your **Mercury Webhook** (Mercury Dashboard → Settings → Webhooks):
   - Destination URL: `https://<your-worker-domain>/webhooks/mercury`
   - Recommended event types: `transaction.created`, `transaction.updated`, `checkingAccount.balance.updated`, `savingsAccount.balance.updated`
   - Copy the signing secret (Mercury displays it once) and store it as a Worker secret:

   ```bash
   npx wrangler secret put MERCURY_WEBHOOK_SECRET
   ```

## License

MIT — see [LICENSE](LICENSE).
