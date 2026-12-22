# SimpleMercury Architecture

SimpleMercury is a single-owner, Simple Bank–inspired envelope budgeting app running on **Cloudflare Workers + D1 (SQLite)** behind **Cloudflare Access**, backed by read-only **Mercury Bank** API data.

## Non-Negotiable Invariants
1. **Read-Only Bank Boundary:** The Worker only calls Mercury read endpoints (`GET /accounts`, `GET /transactions`, `GET /transaction/{id}`, `GET /events`) and receives signed webhooks. It never initiates real transfers or writes to Mercury.
2. **Integer-Cent Money:** All amounts in D1 and domain logic are signed integer cents. Dollars from Mercury are converted at the boundary (`Math.round(amount * 100)`).
3. **Exact Safe-to-Spend & Protected Goals Accounting:**
   - `reserved_envelopes = SUM(MAX(0, checking_envelope_balance))`
   - `protected_goals_total = SUM(MAX(0, protected_goal_balance))`
   - `pending_sweep_to_savings = MAX(0, protected_goals_total - savings.available_balance_cents)`
   - `safe_to_spend_cents = checking.available_balance_cents - reserved_envelopes - pending_sweep_to_savings`
   Overspent envelopes display negative balances while Safe-to-Spend strictly reflects actual remaining Checking cash. Moving funds virtually into Protected Goals reserves them immediately and increments the Mercury Savings sweep reminder; once the real Checking-to-Savings transfer settles in Mercury, Safe-to-Spend remains unchanged with zero drift.
4. **Savings Isolation:** `Mercury Savings` (`role = 'protected_savings'`) transactions never mix with Checking spending envelopes, and excess Savings balances or interest never inflate Checking Safe-to-Spend.
5. **Manual Assignment Wins:** Auto-matching merchant rules only assign transactions where `assignment_source IS NULL`. A user's manual envelope assignment (`assignment_source = 'manual'`) is never overwritten by sync or rules.
6. **Idempotent Sync & Drips:** Events deduplicate by `mercury_events.id`; scheduled drips deduplicate by `UNIQUE(schedule_id, run_key)`. Re-running sync, webhooks, or cron is always safe.
7. **Zero Network I/O in DB Transactions:** Mercury HTTP calls complete before atomic D1 batch writes begin.
8. **Fail-Closed Auth, Disabled `workers.dev`, & Verified Webhooks:** Production Access JWT verification fails closed on UI and `/api/*` and checks `OWNER_EMAIL`/`ALLOWED_EMAILS` (supports comma-separated household emails). Production config sets `workers_dev: false` and `preview_urls: false` so traffic enters strictly through the Access-protected custom domain. Local dev bypass requires explicit `DEV_AUTH_BYPASS=true` with no Access config set. `/webhooks/mercury` rejects requests failing Web Crypto HMAC-SHA256 verification. All responses carry strict security headers (`CSP`, `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`).

## Data Flow

```mermaid
flowchart LR
  Mercury["Mercury API (Read-Only)"] -->|"GET /accounts, /transactions, /events"| Sync["Shared Sync & Event Handler"]
  Mercury -->|"POST /webhooks/mercury (HMAC-SHA256)"| Sync
  Cron["Worker Cron Trigger (Daily)"] -->|"Due Drips + Catch-Up Sync"| Sync
  Cron --> Drips["Idempotent Drip Engine"]
  Sync --> D1[("Cloudflare D1 SQLite")]
  Drips --> D1
  Browser["Owner Browser"] -->|"Cloudflare Access (Email OTP + JWT)"| Worker["Cloudflare Worker UI + /api/*"]
  Worker --> D1
```

## Trust Boundaries & Surface Map

### Read Paths
- `GET /api/dashboard` — Reads Checking/Savings accounts, computes envelope balances and Safe-to-Spend from D1 ledger + eligible transactions, returns sync metadata.
- `GET /api/transactions` — Reads filtered/paginated `mercury_transactions` joined with envelope labels.
- `GET /api/schedules`, `GET /api/rules` — Reads active drip schedules and merchant matching rules.

### Write Paths
- `POST /api/sync` & Cron sync — Pulls Mercury accounts, incremental `/events` cursor, and hydrates new/changed transactions; applies deterministic merchant rules to unassigned transactions.
- `POST /webhooks/mercury` — Verifies HMAC-SHA256 signature, records event in `mercury_events`, hydrates referenced resource if needed, updates balances/transactions via the same handler as pull sync.
- `POST /api/envelopes`, `PATCH /api/envelopes/:id` — Creates or edits virtual envelopes.
- `POST /api/transfers` — Writes paired atomic `ledger_entries` (Safe-to-Spend ↔ Envelope or Envelope ↔ Envelope).
- `PATCH /api/transactions/:id/envelope` — Sets `assignment_source = 'manual'` and optionally upserts a `merchant_rules` entry.
- `POST /api/schedules`, `POST /api/schedules/run`, Cron drips — Evaluates due schedules and writes idempotent `ledger_entries` keyed by `(schedule_id, run_key)`.

### Lifecycle Cascades
- **Archiving an envelope:** Computes its current balance; if positive, appends an `archive_release` ledger entry returning the balance to Safe-to-Spend, pauses any active `drip_schedules` on that envelope, disables `merchant_rules` pointing to it, and preserves historical `mercury_transactions` and `ledger_entries`.
- **Deleting a merchant rule:** Stops future auto-matching without altering past transaction assignments.
- **Mercury transaction state changes:** Pending → `sent` (with optional tip amount adjustment) or `cancelled`/`failed` updates `mercury_transactions` in place; derived envelope balances and Safe-to-Spend recalculate automatically with zero repair jobs.

### Side Channels & Failure Modes
- Unauthorized requests to UI or `/api/*` return `401`/`403` generically without leaking account data.
- Invalid webhook signatures return `401` before parsing business logic.
- Unreachable Mercury API during sync leaves existing D1 balances intact and surfaces `last_sync_error` in dashboard status rather than zeroing balances.
