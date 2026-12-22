# SimpleMercury

SimpleMercury is a self-hosted budgeting app for one person (or two with a joint account) with a personal **Mercury Bank** account, inspired by Simple Bank. It shows what's safe to spend after setting money aside for your goals, and sorts purchases into those goals. It reads your Mercury data but never moves real money: goals and transfers between them exist only in the app. It runs on **Cloudflare Workers + D1 (SQLite)** behind **Cloudflare Access**.

Simple Bank was my favorite banking app and I was really sad when it closed down. Nothing I have found since measured up. Then I found Mercury and it has an API (and an MCP server also!), so I built a frontend to mimic Simple and be happy about my banking app again.

![Desktop home screen: Safe-to-Spend, things that need attention, goals, and recent activity](docs/screenshots/desktop-home.png)

| Home | Choose a goal | One goal | Due dates | Activity |
| :---: | :---: | :---: | :---: | :---: |
| <img src="docs/screenshots/phone-home.png" width="160" alt="Phone home screen with Safe-to-Spend and goals"> | <img src="docs/screenshots/phone-choose-goal.png" width="160" alt="Choosing which goal a purchase comes out of"> | <img src="docs/screenshots/phone-goal.png" width="160" alt="A Groceries goal with auto-funding and recent transactions"> | <img src="docs/screenshots/phone-calendar.png" width="160" alt="Calendar of everything due in a month, with a list of goals and dates"> | <img src="docs/screenshots/phone-activity.png" width="160" alt="Activity filtered to money out this month, with a total"> |

Screenshots use made-up data.

SimpleMercury is an independent project and isn't affiliated with Mercury.

## Features
- **Safe-to-Spend:** Your available Checking balance, minus money set aside in goals and anything you still need to move to Savings. Pending purchases count right away; pending deposits are shown separately until they settle.
- **Goals:** Every pot of money is a goal. **Everyday** goals, like groceries, have no deadline and leftovers build up. **Saving toward** goals have a target date. **Protected in Savings** goals are backed by your Mercury Savings account.
- **Move money:** Drag Safe-to-Spend onto a goal, or one goal onto another. On a phone, use **Move money** or **Add money**.
- **Auto-fund:** Fill a goal by a target date or by a fixed amount, on a daily, weekly, every-two-weeks, twice-monthly, or monthly schedule. New goals offer this as soon as you create them.
- **Due dates:** Tick **Due every month** on a goal and pick the day, like a water bill on the 5th. The goal shows its next due date. Tap it, or choose **Due date calendar** in the **⋯** menu, to see everything due on a monthly calendar. Due dates are reminders only: they don't move money or track whether a bill was paid.
- **Choose a goal:** Unsorted purchases show a **Choose goal** button. You can have a merchant always go to the same goal, or leave a purchase in Safe-to-Spend.
- **Activity:** Search your full history, filter it by goal, date, or money in and out, and see the total for whatever you picked.
- **Needs attention:** The home screen lists overspent goals, transfers to make in Mercury, skipped auto-funding, out-of-date balances, and recent purchases that need a goal.
- **Stays current:** Syncs daily and on demand. Set up the optional **Mercury webhook** and Mercury also tells the app about each transaction as it happens, so purchases show up without waiting for a sync.
- **Works on your phone:** Add it to your home screen to use it like an app.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the balances are calculated, how data flows, and the security model.

## Prerequisites
- **Node.js 22.13+ (22.x) or 24 LTS** and `npm`
- A **Mercury Bank** account with a **Read-Only** API token (Mercury Dashboard → **Settings → API** → create a Read-Only token; tokens begin with `secret-token:`)
- A **Cloudflare** account with a custom domain zone if you want to deploy behind Cloudflare Access (Cloudflare's free tier covers Workers, D1, Cron Triggers, and Access for one or two people)

## Local Quickstart

Clone the repository and install dependencies:

```bash
git clone https://github.com/nmorton13/simple-mercury.git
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

Open `http://localhost:8787` and choose **Sync Mercury** from the **⋯** menu to pull your Checking and Savings accounts and recent transactions.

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

5. Deploy the Worker and set production secrets (do **not** set `DEV_AUTH_BYPASS` in production; authentication fails closed whenever `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is configured; `OWNER_EMAIL` or `ALLOWED_EMAILS` accepts a single email or a comma-separated list, so two people can share one budget):

   ```bash
   npm run deploy
   npx wrangler secret put MERCURY_API_TOKEN -c wrangler.prod.jsonc
   npx wrangler secret put ACCESS_TEAM_DOMAIN -c wrangler.prod.jsonc
   npx wrangler secret put ACCESS_AUD -c wrangler.prod.jsonc
   npx wrangler secret put OWNER_EMAIL -c wrangler.prod.jsonc
   ```

6. Optional: register a **Mercury Webhook** so purchases show up without waiting for a sync (Mercury Dashboard → **Settings → Webhooks**):
   - Destination URL: `https://<your-custom-domain>/webhooks/mercury`
   - Recommended event types: `transaction.created`, `transaction.updated`, `checkingAccount.balance.updated`, `savingsAccount.balance.updated`
   - Copy the signing secret (Mercury displays it once) and store it in Cloudflare:

   ```bash
   npx wrangler secret put MERCURY_WEBHOOK_SECRET -c wrangler.prod.jsonc
   ```

7. Open `https://<your-custom-domain>`, sign in with your Cloudflare Access email code, choose **Sync Mercury** from the **⋯** menu, and optionally tap **Add to Home Screen** on your phone.

## Upgrading an existing installation

1. Take a D1 backup or record a Time Travel recovery point. Confirm `OWNER_EMAIL` or `ALLOWED_EMAILS` is populated and the Access issuer matches `https://<ACCESS_TEAM_DOMAIN>`. Plan a maintenance window: old Workers do not participate in the new revision guard.
2. Apply `migrations/0002_integrity.sql` via the migration command for the intended environment, then update the Worker. Do not run the old Worker against the migrated database. Duplicate primary account roles must be resolved before migration; if an envelope has duplicate schedules only the most recently edited is retained as current. Existing cross-pool automatic assignments are cleared. Check those envelopes after upgrade.
3. Choose **Sync Mercury** from the **⋯** menu until the catch-up warning clears. Each pull processes one page of up to 25 events and up to 10 previously recorded pull resources requiring repair. After the last repair batch, one more clean pull is required to confirm balances. A missing referenced transaction stops the batch for review; do not manually advance the cursor. Compare balances and historical assignments with Mercury before relying on the result. Pre-upgrade manual clears were not distinguishable from never-assigned transactions; reapply intentional exceptions if needed.
4. Test a signed delivery and a pull against a staging account before enabling production automation. The automated tests use synthetic Mercury responses, not a live contract. If a rollback is required, restore matching database and application versions together, accounting for any intervening budget edits.

Later migrations, such as `0003_due_day.sql`, only add columns. Apply them **before** deploying the new Worker: `npm run db:migrate:remote`, then `npm run deploy`.

## When the app says "Sync needed"

The app is holding back Safe-to-Spend because its balances may be wrong. Choose **Sync Mercury** from the **⋯** menu. Auto-funding is blocked on sync errors, incomplete catch-up, an unconfirmed Checking movement, or a full sync older than 25 hours. Cron also requires a successful full sync in the same invocation. Webhooks do not renew the full-sync timestamp. A matching update can reconcile the difference; otherwise a stable full sync after five minutes can confirm an unmatched movement (for example, a bank hold). Always check Mercury itself when the two disagree.

## License

MIT — see [LICENSE](LICENSE).
