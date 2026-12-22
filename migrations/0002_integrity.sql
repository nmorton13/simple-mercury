-- The revision guard aborts an entire D1 batch on a stale read/modify/write.
CREATE TABLE budget_revision (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL CONSTRAINT budget_conflict CHECK (revision >= 0)
);
INSERT INTO budget_revision VALUES (1, 0);
CREATE TABLE transfer_requests (
  request_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  transfer_group_id TEXT NOT NULL UNIQUE
);
ALTER TABLE drip_schedules ADD COLUMN archived_at TEXT;
-- Preserve all historical references. Keep the most recently edited schedule.
UPDATE drip_schedules SET archived_at = CURRENT_TIMESTAMP, active = 0
WHERE id IN (SELECT id FROM (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY envelope_id ORDER BY updated_at DESC, id DESC) AS n
  FROM drip_schedules
) WHERE n > 1);
CREATE UNIQUE INDEX one_schedule ON drip_schedules(envelope_id) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX one_account_role ON mercury_accounts(role) WHERE role IN ('primary_checking','protected_savings');
CREATE INDEX txn_history ON mercury_transactions(created_at DESC, id DESC);
UPDATE merchant_rules SET active = 0 WHERE envelope_id IN (
  SELECT id FROM envelopes WHERE account_role <> 'primary_checking' OR archived_at IS NOT NULL
);
UPDATE mercury_transactions SET envelope_id = NULL, matched_rule_id = NULL, assignment_source = NULL
WHERE assignment_source = 'rule' AND envelope_id IN (
  SELECT id FROM envelopes WHERE account_role <> 'primary_checking'
);
-- Pull events recorded by v1 may never have been hydrated. Repair in bounded chunks.
CREATE TABLE pending_reconciliation (resource_id TEXT PRIMARY KEY);
INSERT OR IGNORE INTO pending_reconciliation
SELECT resource_id FROM mercury_events WHERE resource_type = 'transaction' AND source = 'events_api';
INSERT OR REPLACE INTO sync_state VALUES ('last_sync_error','Reconciliation required after upgrade.',CURRENT_TIMESTAMP);

-- Guard the bank/envelope boundary even if a future writer skips the API checks.
CREATE TRIGGER checking_rules_insert BEFORE INSERT ON merchant_rules
WHEN NEW.active = 1 AND NOT EXISTS (
  SELECT 1 FROM envelopes WHERE id=NEW.envelope_id AND account_role='primary_checking' AND archived_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'Rule requires an active checking envelope');
END;
CREATE TRIGGER checking_rules_update BEFORE UPDATE ON merchant_rules
WHEN NEW.active = 1 AND NOT EXISTS (
  SELECT 1 FROM envelopes WHERE id=NEW.envelope_id AND account_role='primary_checking' AND archived_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'Rule requires an active checking envelope');
END;
CREATE TRIGGER assignment_pool_insert BEFORE INSERT ON mercury_transactions
WHEN NEW.envelope_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM envelopes e JOIN mercury_accounts a ON e.account_role=a.role
  WHERE e.id=NEW.envelope_id AND a.id=NEW.account_id
)
BEGIN
  SELECT RAISE(ABORT, 'Account pool mismatch');
END;
CREATE TRIGGER assignment_pool_update BEFORE UPDATE OF envelope_id,account_id ON mercury_transactions
WHEN NEW.envelope_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM envelopes e JOIN mercury_accounts a ON e.account_role=a.role
  WHERE e.id=NEW.envelope_id AND a.id=NEW.account_id
)
BEGIN
  SELECT RAISE(ABORT, 'Account pool mismatch');
END;
CREATE TRIGGER ledger_integer BEFORE INSERT ON ledger_entries
WHEN typeof(NEW.delta_cents) <> 'integer' OR abs(NEW.delta_cents) > 9007199254740991
BEGIN
  SELECT RAISE(ABORT, 'Invalid ledger cents');
END;
