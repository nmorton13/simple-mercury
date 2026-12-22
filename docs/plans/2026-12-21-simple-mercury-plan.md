---
title: SimpleMercury - Requirements & Implementation Plan
type: plan
date: 2026-12-21
topic: simple-mercury
---

# SimpleMercury — Requirements & Implementation Plan

## Goal Capsule
Build a personal, single-owner **Simple Bank–style envelope budgeting web app** backed by read-only **Mercury Bank** data, hosted on **Cloudflare Workers + D1 (SQLite)** behind **Cloudflare Access**.

- **Primary account roles:**
  - Primary Mercury Checking (`kind: checking`, `role: primary_checking`) → drives **Safe-to-Spend**, **Expenses**, and **Goals**.
  - Mercury Savings (`kind: savings`, `role: protected_savings`) → separate **Protected Goals** pocket outside Safe-to-Spend.
- **Per-milestone discipline:** Run both `complex-project-workflow` and `readme-cold-read` at the end of every milestone.
- **Open blockers:** None. Milestones 1–4 are deployed behind Cloudflare Access; only registering the optional Mercury webhook signing secret remains in Mercury's dashboard.

---

## Product Contract

### Summary
SimpleMercury layers virtual envelope budgeting, scheduled daily/per-paycheck goal drips, and remembered merchant-to-envelope transaction rules on top of Mercury's read-only Accounts, Transactions, Events, and Webhooks APIs—without ever initiating real bank transfers.

### Requirements
- **R1. Read-Only Mercury Sync:** Sync Checking and Savings balances, transactions, and events from `https://api.mercury.com/api/v1` using a read-only secret token. Never call write/transfer endpoints.
- **R2. Safe-to-Spend Hero Balance:** Display Checking Safe-to-Spend prominently with an expandable breakdown (`Mercury Checking Available − Sum(Positive Envelope Balances)`), plus any pending incoming deposits shown separately until settled.
- **R3. Virtual Envelopes (Expenses & Goals):** Create, edit, archive, and organize virtual envelopes on the Checking pool, each displaying current balance, target amount/date (when set), linear progress bar, and funding cadence.
- **R4. Drag-and-Drop Funding:** Drag from the Safe-to-Spend card (or from another envelope) onto any envelope to open a fast amount prompt (`"How much to transfer to Groceries?"`), recording an atomic virtual transfer in the ledger. Also provide click/tap transfer controls for mobile and keyboard use.
- **R5. Automated Goal Drips:** Support target-based funding schedules (e.g., `$500` in 6 months) with selectable cadence: **daily** or **per-paycheck** (weekly, biweekly, semi-monthly 1st/15th, or monthly). Run idempotently via a Cloudflare Worker Cron Trigger with missed-day catch-up and pause/resume controls.
- **R6. Activity Feed & Envelope Assignment:** Show a chronological Activity feed with clean merchant names, amounts, pending/settled status, and a `Spent from` pill. Selecting an envelope on a transaction updates that envelope's balance immediately and offers one-click `"Remember for [Merchant]"` rule creation.
- **R7. Merchant Auto-Matching Rules:** Match incoming transactions deterministically against saved rules (exact `counterparty_id`, normalized `counterparty_name`, or `merchant`/`bank_description` substring) so repeat purchases (e.g., Dillons → Groceries) automatically deduct from the right envelope. Manual reassignment always overrides auto-matching and is never overwritten by subsequent syncs.
- **R8. Separate Protected Goals Pocket:** Display Mercury Savings in its own Protected Goals section completely isolated from Checking Safe-to-Spend (with optional virtual sub-goals on Savings in a later enhancement).
- **R9. Unified Idempotent Event Pipeline:** Feed both pull-based `GET /events` cursor sync (Milestone 1) and push-based Mercury Webhooks (Milestone 4) through one shared, idempotent event handler keyed by `event.id`.
- **R10. Single-Owner Cloudflare Access Security:** Protect the web UI and `/api/*` with Cloudflare Access (emailed one-time code restricted to owner email) plus Worker-side Access JWT verification. Expose only `/health` and `/webhooks/mercury` (verified via Mercury HMAC-SHA256) outside Access.

### Key Decisions (Settled 2026-12-21)
- **Cloudflare Workers + D1 + Access over local-only app** — Fits a single-owner Cloudflare setup, enables mobile access, native Cron Triggers for daily drips, and clean webhook ingestion while still running locally via `wrangler dev`. *(Governs R1, R5, R9, R10)*
- **Savings isolated as Protected Goals over combined pool** — Matches late Simple Bank's Protected Goals mental model and keeps everyday Safe-to-Spend focused on Checking. *(Governs R2, R8)*
- **`availableBalance` as Safe-to-Spend basis** — Pending card swipes reduce Safe-to-Spend immediately while uncleared incoming deposits stay visible as pending until settled. *(Governs R2)*
- **Negative overspend visibility + cash-grounded Safe-to-Spend** — Overspent envelopes display their negative balance (e.g., `-$20.00`), while Safe-to-Spend subtracts `SUM(MAX(0, envelope_balance))` so Safe-to-Spend always reflects actual remaining Checking cash without double-deducting when the deficit is covered. *(Governs R2, R3, R6)*
- **Events API first, Webhooks plugged into the same handler in Milestone 4** — Live API check confirmed `GET /events` and Webhooks share the exact same schema (`mergePatch`, `resourceVersion`), and `transaction` create events omit `counterpartyName`/`accountId` so full transaction hydration is required either way. *(Governs R1, R9)*

### Scope Boundaries (Non-Goals for v1)
- No real money transfers, bill-pay initiation, or write calls to Mercury.
- No multi-user accounts, household sharing, or public sign-up.
- No LLM/AI categorization inside the sync loop (100% deterministic rules).
- No third-party bank aggregators (Plaid/SimpleFIN); direct Mercury API only.

---

## Ledger & Accounting Model

All monetary values are stored as **signed integer cents** (`INTEGER`).

### Envelope Balance Formula
For any envelope `e` belonging to Checking:

```text
envelope_balance_cents(e) =
    COALESCE(SUM(ledger_entries.delta_cents WHERE envelope_id = e), 0)
  + COALESCE(SUM(mercury_transactions.amount_cents
        WHERE envelope_id = e
          AND (
               status = 'sent'
            OR (status = 'pending' AND amount_cents < 0)
          )
    ), 0)
```

### Safe-to-Spend Formula
For the active Checking account:

```text
reserved_cents      = SUM(MAX(0, envelope_balance_cents(e)))  for all active Checking envelopes
safe_to_spend_cents = checking.available_balance_cents - reserved_cents
pending_in_cents    = SUM(amount_cents) for Checking txns WHERE status = 'pending' AND amount_cents > 0
```

### Why This Formula Never Drifts
1. **Normal spend from envelope:** Checking `available_balance_cents` drops by `-$64.18`, Groceries drops by `-$64.18`, so `safe_to_spend_cents` stays unchanged.
2. **Unassigned spend:** Checking drops by `-$50.00`, envelopes stay unchanged, so `safe_to_spend_cents` drops by `-$50.00`.
3. **Overspending an envelope:** `$120` swipe against `$100` Groceries leaves Groceries at `-$20.00`. `MAX(0, -2000) = 0`, so Safe-to-Spend automatically absorbs the `$20.00` overage. Dragging `+$20.00` from Safe-to-Spend back to Groceries brings Groceries to `$0.00` without deducting a second `$20.00` from Safe-to-Spend.
4. **Tip adjustments & cancellations:** When Mercury updates a pending charge from `-$40.00` to `-$48.00` or cancels it (`status = 'cancelled'`), updating `mercury_transactions` automatically recomputes the exact envelope balance and Safe-to-Spend.

---

## D1 SQLite Schema (`migrations/0001_initial.sql`)

```sql
-- Synced Mercury accounts (Checking & Savings)
CREATE TABLE mercury_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- 'checking' | 'savings' | ...
  status TEXT NOT NULL,               -- 'active' | ...
  role TEXT NOT NULL DEFAULT 'ignored', -- 'primary_checking' | 'protected_savings' | 'ignored'
  current_balance_cents INTEGER NOT NULL DEFAULT 0,
  available_balance_cents INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT NOT NULL
);

-- Virtual envelopes (Expenses & Goals)
CREATE TABLE envelopes (
  id TEXT PRIMARY KEY,                -- UUID
  account_role TEXT NOT NULL DEFAULT 'primary_checking',
  kind TEXT NOT NULL DEFAULT 'expense', -- 'expense' | 'goal'
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0f766e',
  icon TEXT,
  target_cents INTEGER,               -- optional target (e.g. 50000 for $500)
  target_date TEXT,                   -- optional ISO date YYYY-MM-DD
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Immutable ledger of virtual moves & automated drips
-- Positive delta_cents = funds added to envelope from Safe-to-Spend (or source envelope)
-- Negative delta_cents = funds returned to Safe-to-Spend (or moved out to another envelope)
CREATE TABLE ledger_entries (
  id TEXT PRIMARY KEY,                -- UUID
  transfer_group_id TEXT NOT NULL,    -- pairs envelope-to-envelope moves
  envelope_id TEXT NOT NULL REFERENCES envelopes(id),
  entry_type TEXT NOT NULL,           -- 'manual_transfer' | 'scheduled_drip' | 'archive_release'
  delta_cents INTEGER NOT NULL,
  note TEXT,
  schedule_id TEXT REFERENCES drip_schedules(id),
  run_key TEXT,                       -- e.g. '2026-12-21' for idempotent drips
  created_at TEXT NOT NULL,
  UNIQUE(schedule_id, run_key)
);

-- Automated drip schedules (daily or paycheck cadence)
CREATE TABLE drip_schedules (
  id TEXT PRIMARY KEY,                -- UUID
  envelope_id TEXT NOT NULL REFERENCES envelopes(id),
  cadence TEXT NOT NULL,              -- 'daily' | 'weekly' | 'biweekly' | 'semimonthly' | 'monthly'
  mode TEXT NOT NULL,                 -- 'fixed_amount' | 'target_date'
  amount_cents INTEGER,               -- used when mode = 'fixed_amount'
  target_cents INTEGER,               -- used when mode = 'target_date'
  target_date TEXT,                   -- YYYY-MM-DD when mode = 'target_date'
  anchor_date TEXT NOT NULL,          -- start date / payday anchor YYYY-MM-DD
  next_run_date TEXT NOT NULL,        -- YYYY-MM-DD
  active INTEGER NOT NULL DEFAULT 1,
  stop_at_target INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Merchant auto-matching rules (evaluated by priority ASC, then specificity)
CREATE TABLE merchant_rules (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id),
  match_type TEXT NOT NULL,           -- 'counterparty_id' | 'counterparty_name' | 'description_contains'
  match_value TEXT NOT NULL,          -- exact ID or lowercased normalized text
  priority INTEGER NOT NULL DEFAULT 100,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(match_type, match_value)
);

-- Synced Mercury transactions
CREATE TABLE mercury_transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES mercury_accounts(id),
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL,               -- 'pending' | 'sent' | 'cancelled' | 'failed'
  kind TEXT,
  counterparty_id TEXT,
  counterparty_name TEXT,
  merchant_name TEXT,
  bank_description TEXT,
  mercury_category TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  posted_at TEXT,
  estimated_delivery_date TEXT,
  envelope_id TEXT REFERENCES envelopes(id),
  assignment_source TEXT,             -- 'manual' | 'rule' | NULL (Safe-to-Spend)
  matched_rule_id TEXT REFERENCES merchant_rules(id),
  raw_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Idempotency & audit log for Mercury Events API + Webhooks
CREATE TABLE mercury_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,               -- 'events_api' | 'webhook'
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  resource_version INTEGER,
  occurred_at TEXT NOT NULL,
  changed_paths_json TEXT,
  merge_patch_json TEXT,
  previous_values_json TEXT,
  processed_at TEXT NOT NULL
);

-- Sync cursors & key-value operational state
CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,               -- 'events_cursor', 'last_full_sync_at', 'last_drip_run_date'
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_ledger_envelope ON ledger_entries(envelope_id);
CREATE INDEX idx_txns_account_created ON mercury_transactions(account_id, created_at DESC);
CREATE INDEX idx_txns_envelope_status ON mercury_transactions(envelope_id, status);
CREATE INDEX idx_events_resource ON mercury_events(resource_type, resource_id, resource_version);
CREATE INDEX idx_schedules_due ON drip_schedules(active, next_run_date);
```

---

## Worker API & Route Surface

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | Public (minimal `{ ok: true }`) | Liveness probe |
| `POST /webhooks/mercury` | Mercury HMAC-SHA256 signature | Real-time push into shared event handler (Milestone 4) |
| `GET /` and static assets | Cloudflare Access + JWT check | SimpleMercury web dashboard |
| `GET /api/dashboard` | Cloudflare Access + JWT check | Safe-to-Spend breakdown, Checking envelopes, Savings pocket, sync status |
| `POST /api/sync` | Cloudflare Access + JWT check | Manual on-demand Mercury sync (accounts + events + transactions) |
| `POST /api/envelopes` / `PATCH /api/envelopes/:id` / `DELETE /api/envelopes/:id` | Cloudflare Access + JWT check | Create, update, reorder, archive envelope (releasing remaining funds to Safe-to-Spend) |
| `POST /api/transfers` | Cloudflare Access + JWT check | Virtual transfer: Safe-to-Spend ↔ Envelope, or Envelope → Envelope |
| `GET /api/transactions` | Cloudflare Access + JWT check | Paginated/filterable Activity feed |
| `PATCH /api/transactions/:id/envelope` | Cloudflare Access + JWT check | Assign/unassign transaction envelope + optional `rememberRule: true` |
| `GET/POST/PATCH/DELETE /api/schedules` | Cloudflare Access + JWT check | Manage daily/per-paycheck drip schedules + preview calculated per-period amount |
| `POST /api/schedules/run` | Cloudflare Access + JWT check | Trigger due drip evaluation manually (same engine as Cron) |
| `GET/POST/DELETE /api/rules` | Cloudflare Access + JWT check | View, create, or delete merchant auto-matching rules |

---

## 4-Milestone Build Plan

### Milestone 1: Project Scaffold, D1 Schema, Ledger Math & Read-Only Mercury Sync (Completed)
**Goal:** Working local Cloudflare Worker (`wrangler dev`) with D1 migrations, verified Safe-to-Spend accounting unit tests, and real read-only Mercury sync against Checking and Savings.
- [x] Initialize `package.json`, `tsconfig.json`, `wrangler.jsonc` (D1 binding `DB`, `[assets]` binding, observability logs & traces enabled, cron trigger configured).
- [x] Configure `.gitignore` (`.env`, `.dev.vars`, `.wrangler/`, `node_modules/`, `dist/`) and `.dev.vars.example`.
- [x] Create `migrations/0001_initial.sql` and apply to local D1 via `wrangler d1 migrations apply --local`.
- [x] Implement `src/lib/mercury.ts` (typed read-only client for `/accounts`, `/transactions`, `/transaction/{id}`, `/events` with cursor pagination).
- [x] Implement `src/lib/ledger.ts` (pure, deterministic Safe-to-Spend, envelope balance, transfer validation, and overspend math).
- [x] Implement `src/lib/sync.ts` (shared idempotent event applier + full-sync bootstrap + transaction hydration when `transaction` events omit merchant fields).
- [x] Implement core read/write API endpoints (`/health`, `/api/dashboard`, `/api/sync`, `/api/envelopes`, `/api/transfers`, `/api/transactions`).
- [x] Write automated tests (Vitest) covering normal spend, overspend + recovery, pending debit vs pending incoming credit, tip/cancellation handling, and live read-only local sync smoke test.
- [x] Run `complex-project-workflow` and `readme-cold-read` checks.

### Milestone 2: Simple Bank–Inspired Web Dashboard (Completed)
**Goal:** Calm, fast, desktop-and-mobile web UI modeled on late Simple Bank (2019–2021) served directly from the Worker's `[assets]` binding.
- [x] Build the header (`Overview`, `Expenses`, `Goals`, `Activity`, `Rules`, `Sync Mercury` button + last-synced timestamp).
- [x] Build the **Safe-to-Spend** hero card with expandable balance math (`Checking Available − Envelopes = Safe-to-Spend`, plus pending incoming badge).
- [x] Build **Expenses & Goals** cards with linear progress bars, negative overspend styling, target countdown, drag-and-drop funding, and click/tap transfer fallback.
- [x] Build the **Activity** feed with merchant search, status badges (`Pending` / `Settled`), inline `Spent from` envelope selector on Checking transactions, and one-click `"Remember"` merchant rule creation.
- [x] Build the **Protected Goals** panel displaying Mercury Savings cleanly separated from Safe-to-Spend.
- [x] Run `complex-project-workflow` and `readme-cold-read` checks.

### Milestone 3: Automated Goal Drips & Merchant Auto-Matching Engine (Completed)
**Goal:** Hands-free daily/per-paycheck goal funding and automatic merchant categorization.
- [x] Implement `src/lib/rules.ts`: deterministic matcher (`counterparty_id` exact → normalized `counterparty_name` exact → `description_contains` substring), applied only to Checking transactions while preserving any `manual` assignment.
- [x] Add `"Apply rule to existing unassigned Checking transactions"` support when saving a rule.
- [x] Implement `src/lib/drips.ts`: `target_date` dynamic recalculation, `fixed_amount`, daily/weekly/biweekly/semimonthly/monthly cadences, idempotent catch-up via `UNIQUE(schedule_id, run_key)`, and Safe-to-Spend guardrails.
- [x] Wire Cloudflare Worker `scheduled()` Cron handler (`0 12 * * *` UTC) to run due drips and a safety-net Mercury sync.
- [x] Add UI controls for creating/editing/pausing drip schedules (with live per-period preview) and managing merchant rules.
- [x] Unit tests for month-end dates, 183-day exact target-date simulation, rule precedence, and RS256 Access JWT + HMAC verification.
- [x] Run `complex-project-workflow` and `readme-cold-read` checks.

### Milestone 4: Cloudflare Access, Mercury Webhooks & Production Deploy (Deployed)
**Goal:** Hardened single-owner production deployment on Cloudflare with instant webhook updates.
- [x] Implement `src/lib/auth.ts`: verify `Cf-Access-Jwt-Assertion` against `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` (cached JWKS via Web Crypto) and check `aud` + allowed email; fail closed whenever Access env vars are configured.
- [x] Implement `POST /webhooks/mercury`: verify Mercury's HMAC-SHA256 signature with constant-time comparison (`crypto.subtle.verify`), pass the verified event into `applyMercuryEvent()`, and return `200`.
- [x] Create remote D1 database, run `wrangler d1 migrations apply --remote`, and set Worker secrets (`MERCURY_API_TOKEN`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `OWNER_EMAIL`) via gitignored `wrangler.prod.jsonc`.
- [x] Deploy via `wrangler deploy` with `workers_dev: false` on custom domain and configure Cloudflare Access applications (owner email OTP on `/` + `/api/*`; bypass for `/webhooks/mercury` and `/health`).
- [ ] Register Mercury webhook endpoint in Mercury Dashboard and set `MERCURY_WEBHOOK_SECRET` (optional for real-time push; daily Cron + on-demand Sync already active).
- [x] Run `complex-project-workflow` Pre-Ship Checklist and `readme-cold-read` final pass (verified live unauthenticated `302` Access redirect on `/` & `/api/dashboard`, `200` on `/health`, and `401` HMAC refusal on `/webhooks/mercury`).

---

## Deferred / Nice-to-Have Follow-Ups (Post-v1)
- Virtual sub-goals inside the Savings Protected Goals pocket.
- Deposit-triggered paycheck funding (drip fires automatically when a matching payroll deposit settles, in addition to calendar cadence).
- Monthly cash-flow sparkline and envelope spending history chart.
- CSV/JSON ledger export.
