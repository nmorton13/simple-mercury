-- SimpleMercury initial D1 SQLite schema
-- All monetary quantities are stored as signed integer cents.

CREATE TABLE IF NOT EXISTS mercury_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'ignored',
  current_balance_cents INTEGER NOT NULL DEFAULT 0,
  available_balance_cents INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS envelopes (
  id TEXT PRIMARY KEY,
  account_role TEXT NOT NULL DEFAULT 'primary_checking',
  kind TEXT NOT NULL DEFAULT 'expense',
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0f766e',
  icon TEXT,
  target_cents INTEGER,
  target_date TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drip_schedules (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id),
  cadence TEXT NOT NULL,
  mode TEXT NOT NULL,
  amount_cents INTEGER,
  target_cents INTEGER,
  target_date TEXT,
  anchor_date TEXT NOT NULL,
  next_run_date TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  stop_at_target INTEGER NOT NULL DEFAULT 1,
  last_skipped_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  transfer_group_id TEXT NOT NULL,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id),
  entry_type TEXT NOT NULL,
  delta_cents INTEGER NOT NULL,
  note TEXT,
  schedule_id TEXT REFERENCES drip_schedules(id),
  run_key TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(schedule_id, run_key)
);

CREATE TABLE IF NOT EXISTS merchant_rules (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id),
  match_type TEXT NOT NULL,
  match_value TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(match_type, match_value)
);

CREATE TABLE IF NOT EXISTS mercury_transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES mercury_accounts(id),
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL,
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
  assignment_source TEXT,
  matched_rule_id TEXT REFERENCES merchant_rules(id),
  raw_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mercury_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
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

CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_envelope ON ledger_entries(envelope_id);
CREATE INDEX IF NOT EXISTS idx_txns_account_created ON mercury_transactions(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_txns_envelope_status ON mercury_transactions(envelope_id, status);
CREATE INDEX IF NOT EXISTS idx_events_resource ON mercury_events(resource_type, resource_id, resource_version);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON drip_schedules(active, next_run_date);
