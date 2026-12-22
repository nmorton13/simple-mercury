# SimpleMercury

SimpleMercury is a self-hosted budgeting app for one person (or two with a joint account) with a personal [**Mercury**](https://mercury.com/) account, inspired by Simple Bank. It shows what's safe to spend after setting money aside for your goals, and sorts purchases into those goals. It reads your Mercury data but never moves real money: goals and transfers between them exist only in the app. It runs on **Cloudflare Workers + D1 (SQLite)** behind **Cloudflare Access**.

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
- **Stays current:** On Cloudflare, syncs daily and on demand (at home, you sync it yourself). Set up the optional **Mercury webhook** and Mercury also tells the app about each transaction as it happens, so purchases show up without waiting for a sync.
- **Works on your phone:** Add it to your home screen to use it like an app.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the balances are calculated, how data flows, and the security model.

## Two ways to host it yourself

There's no SimpleMercury service to sign up for. You run your own copy, and your budget stays in your own database.

- **On Cloudflare:** works on your phone and for two people, and syncs every day. See [Deploying to Cloudflare](#deploying-to-cloudflare).
- **On a computer you own:** start with the [Local Quickstart](#local-quickstart). **Syncing is manual here:** the app doesn't sync or auto-fund by itself, so use **Sync Mercury** and **Run auto-funding now** in the **⋯** menu. [Back up your local budget](#backups-and-recovery) regularly.

To reach a home copy from your phone, it works with **Tailscale Serve**, including people you've invited to your tailnet. In `.dev.vars`, remove `DEV_AUTH_BYPASS` and add:

```dotenv
TAILSCALE_HOST=my-mac.tail1234.ts.net
# Tailscale logins to let in
ALLOWED_EMAILS=you@example.com,partner@example.com
```

Then run `npm run dev -- --ip 127.0.0.1` (keep the `--ip` part, so Tailscale is the only way in) and `tailscale serve --bg 8787`. A **Cloudflare Tunnel** with Cloudflare Access should work too, but is untested.

## Prerequisites
- **Node.js 22.13+ (22.x) or 24 LTS** and `npm`
- A **Mercury Bank** account with a **Read-Only** API token (Mercury Dashboard → **Settings → API** → create a Read-Only token; tokens begin with `secret-token:`)
- To host it on Cloudflare: a **Cloudflare** account with a custom domain (Cloudflare's free tier covers Workers, D1, Cron Triggers, and Access for one or two people)

### Which accounts does SimpleMercury use?

On the first sync, SimpleMercury uses the first active Checking account and the first active Savings account returned by Mercury. It remembers those choices on later syncs. Only the selected accounts supply the balances used for Safe-to-Spend and protected goals. If you have multiple accounts of either type, check the balances against Mercury before funding goals. The app has no account picker.

## Install SimpleMercury

For either hosting option, clone the repository and install dependencies once:

```bash
git clone https://github.com/nmorton13/simple-mercury.git
cd simple-mercury
npm install
```

Run the remaining commands from the `simple-mercury` directory. For Cloudflare hosting, skip straight to [Deploying to Cloudflare](#deploying-to-cloudflare).

## Local Quickstart

Start with [Install SimpleMercury](#install-simplemercury).

Create a local `.dev.vars` file from the template (never commit `.dev.vars` or `.env`):

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` and add your read-only Mercury token:

```dotenv
MERCURY_API_TOKEN=secret-token:mercury_production_your_token_here
DEV_AUTH_BYPASS=true
```

Set up the local database:

```bash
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

Open `http://localhost:8787` and choose **Sync Mercury** from the **⋯** menu to pull your Checking and Savings accounts and recent transactions. The first sync can take several tries: keep choosing **Sync Mercury** until Safe-to-Spend appears.

## Deploying to Cloudflare

Complete [Install SimpleMercury](#install-simplemercury) first. You can skip the local database and `.dev.vars` setup.

`wrangler.jsonc` stays generic for local development and public Git sharing. Personal production identifiers (your remote D1 `database_id` and custom domain) belong in a gitignored `wrangler.prod.jsonc`.

1. Authenticate Wrangler with your Cloudflare account:

   ```bash
   npx wrangler login
   ```

2. Copy the production config template:

   ```bash
   cp wrangler.prod.example.jsonc wrangler.prod.jsonc
   ```

3. Create the database. Keep this name, since the config and scripts use it:

   ```bash
   npx wrangler d1 create simple-mercury-db
   ```

   Put the `database_id` it prints, and your custom domain (e.g., `budget.example.com`), into `wrangler.prod.jsonc`. Then set up the tables:

   ```bash
   npm run db:migrate:remote
   ```

   Keep `"workers_dev": false` and `"preview_urls": false` in `wrangler.prod.jsonc` so all traffic goes strictly through your Access-protected custom domain with no `*.workers.dev` exposure.

4. Create two **Cloudflare Access** self-hosted applications (Zero Trust → Access → Applications):
   - **Main app (`budget.example.com`):** Allow policy restricted to your email(s) (one-time code sign-in). Note its **Application Audience (AUD) Tag** and your Zero Trust **team domain**, such as `your-team.cloudflareaccess.com`.
   - **Bypass app (`budget.example.com/health` and `budget.example.com/webhooks/mercury`):** Bypass policy for `Everyone` so health checks and HMAC-signed Mercury webhooks reach the Worker.

5. Deploy the Worker and set production secrets. For `ACCESS_TEAM_DOMAIN`, enter the full `your-team.cloudflareaccess.com` (do **not** set `DEV_AUTH_BYPASS` in production; authentication fails closed whenever `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is configured; `OWNER_EMAIL` or `ALLOWED_EMAILS` accepts a single email or a comma-separated list, so two people can share one budget):

   ```bash
   npm run deploy
   npx wrangler secret put MERCURY_API_TOKEN -c wrangler.prod.jsonc
   npx wrangler secret put ACCESS_TEAM_DOMAIN -c wrangler.prod.jsonc
   npx wrangler secret put ACCESS_AUD -c wrangler.prod.jsonc
   npx wrangler secret put OWNER_EMAIL -c wrangler.prod.jsonc
   ```

6. Optional: register a **Mercury Webhook** so purchases show up without waiting for a sync (Mercury Dashboard → **Settings → Webhooks**):
   - Destination URL: `https://budget.example.com/webhooks/mercury`
   - Recommended event types: `transaction.created`, `transaction.updated`, `checkingAccount.balance.updated`, `savingsAccount.balance.updated`
   - Copy the signing secret (Mercury displays it once) and store it in Cloudflare:

   ```bash
   npx wrangler secret put MERCURY_WEBHOOK_SECRET -c wrangler.prod.jsonc
   ```

7. Open `https://budget.example.com`, sign in with your Cloudflare Access email code, and choose **Sync Mercury** from the **⋯** menu. The first sync can take several tries: keep choosing **Sync Mercury** until Safe-to-Spend appears. On your phone, tap **Add to Home Screen** to use it like an app.

## Getting updates

Run `git pull`, `npm install`, `npm run db:migrate:remote`, then `npm run deploy`. For a home copy, use `npm run db:migrate:local` and restart the app instead of the last two.

## Backups and recovery

Mercury can supply bank transactions again, but only your SimpleMercury database holds your goals, virtual transfers, purchase assignments, merchant rules, and auto-funding schedules. Keep backups on encrypted storage outside the repository. They contain private financial data. Store your configuration and secrets separately.

### Cloudflare

[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) automatically keeps 7 days of history on Workers Free and 30 days on Workers Paid. To undo an accidental change, open `simple-mercury-db` in the Cloudflare dashboard and use **Time Travel** to choose a time just before the change. **Restoring rewinds the entire budget**, including other people's edits. Export the current database first and keep the undo bookmark Cloudflare provides.

For an independent copy, run this from the project directory in Bash or Zsh. Choose a quiet time because [D1 blocks other database requests during an export](https://developers.cloudflare.com/d1/cli-commands/).

```bash
npx wrangler d1 export simple-mercury-db --remote -c wrangler.prod.jsonc \
  --output="$HOME/simple-mercury-$(date -u +%Y%m%dT%H%M%SZ).sql"
```

The file is plain SQL. To check that you can recover it, [import the SQL into a new, empty D1 database](https://developers.cloudflare.com/d1/best-practices/import-export-data/) and verify your goals and ledger there before switching the app to that database.

### Home hosting

Stop the app with Ctrl+C, then copy the entire `.wrangler/state/` directory to your backup location. You may need to show hidden files to see `.wrangler`. Once the copy finishes, restart with your usual command. For Tailscale Serve, keep using `npm run dev -- --ip 127.0.0.1`.

To restore, stop the app, move the current `.wrangler/state/` aside, and put the saved directory back at `.wrangler/state/`. Run `npm run db:migrate:local` to apply any newer migrations, then restart. Check your goals and balances before running auto-funding.

## When the app says "Sync needed"

The app hides Safe-to-Spend and pauses auto-funding when its balances might be wrong, or when it's been more than 25 hours since the last full sync. Choose **Sync Mercury** from the **⋯** menu. If that doesn't clear it, wait five minutes and sync again: a bank hold can take a second look to confirm. If the app and Mercury ever disagree, trust Mercury.

## License

MIT — see [LICENSE](LICENSE).
