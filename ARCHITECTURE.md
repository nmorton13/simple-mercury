# SimpleMercury Architecture

SimpleMercury is a single-budget (one person, or two sharing it), Simple Bank–inspired envelope budgeting app running on **Cloudflare Workers + D1 (SQLite)** behind **Cloudflare Access**, backed by read-only **Mercury Bank** API data.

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
6. **Idempotent Sync & Drips:** Events deduplicate by `mercury_events.id`; scheduled drips deduplicate by `UNIQUE(schedule_id, run_key)`. A repeated transfer with the same `request_id` and payload returns the original group.
7. **Zero Network I/O in DB Transactions:** Mercury HTTP calls complete before atomic D1 batch writes begin.
8. **Fail-Closed Auth, Disabled `workers.dev`, & Verified Webhooks:** Production Access JWT verification fails closed on UI and `/api/*` and checks `OWNER_EMAIL`/`ALLOWED_EMAILS` (supports comma-separated household emails). Production config sets `workers_dev: false` and `preview_urls: false` so traffic enters strictly through the Access-protected custom domain. Local dev bypass on loopback hosts requires explicit `DEV_AUTH_BYPASS=true` with no Access config set. `/webhooks/mercury` rejects requests failing Web Crypto HMAC-SHA256 verification. All responses carry strict security headers (`CSP`, `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`).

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
- `GET /api/transactions` — Reads filtered/paginated `mercury_transactions` joined with envelope labels. Filters: `search`, `envelope_id`, `account_role`, `needs_goal=1`, `direction=in|out`, and `since`/`until` on the posted date (created date until posted). `summary=1` adds a count of every match, plus money totals that leave out failed and cancelled transactions, pending deposits, and internal transfers.
- `GET /api/schedules`, `GET /api/rules` — Reads active drip schedules and merchant matching rules.
- `GET /health` — Public liveness check; returns no account data.

### Write Paths
- `POST /api/sync` & Cron sync — Pulls Mercury accounts, incremental `/events` cursor, and hydrates new/changed transactions; applies deterministic merchant rules to unassigned transactions.
- `POST /webhooks/mercury` — Acknowledges Mercury's empty unsigned reachability verification ping (`0` bytes, no signature) with `200` without touching D1 or Mercury; for all event payloads, verifies the HMAC-SHA256 signature + 5-minute replay window, hydrates the referenced transaction, and commits balances, transactions, and event receipt atomically via the shared reconciler.
- `POST /api/envelopes`, `PATCH /api/envelopes/:id`, `DELETE /api/envelopes/:id` — Creates, edits, or archives virtual envelopes.
- `POST /api/transfers` — Writes paired atomic `ledger_entries` (Safe-to-Spend ↔ Envelope or Envelope ↔ Envelope).
- `PATCH /api/transactions/:id/envelope` — Sets `assignment_source = 'manual'` and optionally upserts a `merchant_rules` entry.
- `POST /api/rules`, `DELETE /api/rules/:id` — Creates or deletes merchant matching rules.
- `POST /api/schedules`, `DELETE /api/schedules/:id` — Creates, updates, or archives a goal's auto-fund schedule.
- `POST /api/schedules/run`, Cron drips — Evaluates due schedules and writes idempotent `ledger_entries` keyed by `(schedule_id, run_key)`.

### Lifecycle Cascades
- **Archiving an envelope:** Computes its current balance; if positive, appends an `archive_release` ledger entry returning the balance to Safe-to-Spend, pauses any active `drip_schedules` on that envelope, disables `merchant_rules` pointing to it, and preserves historical `mercury_transactions` and `ledger_entries`.
- **Deleting a merchant rule:** Stops future auto-matching without altering past transaction assignments.
- **Mercury transaction state changes:** Pending → `sent` (with optional tip amount adjustment) or `cancelled`/`failed` updates `mercury_transactions` in place; derived envelope balances and Safe-to-Spend recalculate on reconciliation.

### Side Channels & Failure Modes
- Unauthorized requests to UI or `/api/*` return `401`/`403` generically without leaking account data.
- Without Access config, `TAILSCALE_HOST` accepts requests to that exact hostname whose `Tailscale-User-Login` is in `OWNER_EMAIL`/`ALLOWED_EMAILS`. Tailscale Serve sets that header and strips forged copies, but it is unsigned, so the app must listen on loopback only. Any Access setting disables this path. `DEV_AUTH_BYPASS` refuses requests that carry forwarding headers, so a tunnel can't expose it.
- Invalid webhook signatures return `401` before parsing business logic.
- Unreachable Mercury API during sync leaves existing D1 balances intact and surfaces `last_sync_error` in dashboard status rather than zeroing balances.

## Reconciliation and consistency

- All Worker budget writes start a D1 batch with a compare-and-swap against `budget_revision`. The named `budget_conflict` CHECK rolls back a stale batch. Clients should refresh on HTTP 409. Direct SQL writes outside the Worker do not participate in this protocol.
- Pull and push fetch current account balances before and after recent transaction and event-detail reads. A changing account snapshot, missing tracked account or failed hydration aborts reconciliation. Delayed event patches are not trusted as current balances. Only pull can advance the cursor and certify freshness. Legacy repair rows without new events are excluded from the Checking movement comparison; a separate clean pull must follow the final repair batch. Successful partial batches retain progress but do not certify freshness.
- Mercury endpoints are not a transactional snapshot. Comparing Checking movements with changed eligible transactions detects some endpoint lag, not every possible timing discrepancy. `sync.fresh` indicates an error-free, confirmed full sync within 25 hours; public `safe_to_spend_cents` is null otherwise. See README for catch-up behavior.
- A manual assignment with a null envelope is a deliberate Safe-to-Spend selection. Only eligible Checking transactions without an assignment source can be auto-matched. Rule deletion disables future matches; schedule deletion archives the schedule without removing ledger history. New and edited schedules use past anchors only to establish cadence; they never backfill dates before creation or edit. Existing due schedules still catch up after missed runs.
- `GET /api/transactions` orders by `(created_at, id)` descending; pass `before` and `before_id` from the last row together to continue. New syncs retain normalized fields rather than raw transaction payloads or event patches. Existing historical records and backups may still contain these data.
- The UI calls every envelope a goal. Tables, API fields and server errors keep the name `envelope`. Goals are grouped by `account_role` and whether the goal or its schedule has a target date (`public/goals.js`); the stored `envelopes.kind` value is no longer read or sent by the UI.
- The UI asks for a goal only when a Checking purchase has neither an `envelope_id` nor an `assignment_source`, so a deliberate Safe-to-Spend choice is not asked about again.
- `envelopes.due_day` (1-31, optional) is a monthly reminder only. It never affects balances or auto-funding, and the app doesn't track whether a bill was paid. Days past the end of a month mean its last day, and the next date is worked out in the viewer's local time (`public/calendar.js`).
- A new auto-fund starts as a fixed amount unless the goal has a target date. Saving a "reach target by date" schedule also writes that date to the goal, which moves it under "Saving toward"; clearing it takes an edit to both.
- Auto-funding is blocked on sync errors, incomplete catch-up, an unconfirmed Checking movement, or a full sync older than 25 hours. Cron also requires a successful full sync in the same invocation. Webhooks do not renew the full-sync timestamp. A matching update can reconcile a discrepancy; otherwise a stable full sync after five minutes can confirm an unmatched movement, such as a bank hold.

## Upgrading from the first version

Only for installations made before `migrations/0002_integrity.sql`.

1. Take a D1 backup or record a Time Travel recovery point. Confirm `OWNER_EMAIL` or `ALLOWED_EMAILS` is populated and the Access issuer matches `https://<ACCESS_TEAM_DOMAIN>`. Plan a maintenance window: old Workers do not participate in the new revision guard.
2. Apply `migrations/0002_integrity.sql` via the migration command for the intended environment, then update the Worker. Do not run the old Worker against the migrated database. Duplicate primary account roles must be resolved before migration; if an envelope has duplicate schedules only the most recently edited is retained as current. Existing cross-pool automatic assignments are cleared. Check those envelopes after upgrade.
3. Choose **Sync Mercury** from the **⋯** menu until the catch-up warning clears. Each pull processes one page of up to 25 events and up to 10 previously recorded pull resources requiring repair. After the last repair batch, one more clean pull is required to confirm balances. A missing referenced transaction stops the batch for review; do not manually advance the cursor. Compare balances and historical assignments with Mercury before relying on the result. Pre-upgrade manual clears were not distinguishable from never-assigned transactions; reapply intentional exceptions if needed.
4. Test a signed delivery and a pull against a staging account before enabling production automation. The automated tests use synthetic Mercury responses, not a live contract. If a rollback is required, restore matching database and application versions together, accounting for any intervening budget edits.
