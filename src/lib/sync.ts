import { dollarsToCents, transactionCountsTowardBalance } from "./ledger.ts";
import type { MercuryClient } from "./mercury.ts";
import { matchTransactionToRule } from "./rules.ts";
import type {
  AccountRole,
  MerchantRuleRow,
  MercuryApiAccount,
  MercuryApiEvent,
  MercuryApiTransaction,
} from "./types.ts";

function extractMerchantName(txn: MercuryApiTransaction): string | null {
  if (!txn.merchant) return null;
  if (typeof txn.merchant === "string") return txn.merchant;
  return txn.merchant.name ?? null;
}

function chooseDefaultRole(
  account: MercuryApiAccount,
  assignedRoles: Set<AccountRole>,
): AccountRole {
  const kind = account.kind.toLowerCase();
  if (kind === "checking" && account.status === "active" && !assignedRoles.has("primary_checking")) {
    assignedRoles.add("primary_checking");
    return "primary_checking";
  }
  if (kind === "savings" && account.status === "active" && !assignedRoles.has("protected_savings")) {
    assignedRoles.add("protected_savings");
    return "protected_savings";
  }
  return "ignored";
}

function buildTransactionUpsertStatement(
  db: D1Database,
  txn: MercuryApiTransaction,
  accountRole: AccountRole,
  rules: ReadonlyArray<MerchantRuleRow>,
  existingAssignment: {
    envelope_id: string | null;
    assignment_source: string | null;
    matched_rule_id: string | null;
  } | null,
  nowIso: string,
): D1PreparedStatement {
  const merchantName = extractMerchantName(txn);
  let envelopeId = existingAssignment?.envelope_id ?? null;
  let assignmentSource = existingAssignment?.assignment_source ?? null;
  let matchedRuleId = existingAssignment?.matched_rule_id ?? null;

  const amountCents = dollarsToCents(txn.amount);

  // Invariants:
  // 1. Only primary_checking transactions that affect balances match Checking envelopes
  //    (Savings, pending deposits, and cancelled/failed transactions stay unassigned).
  // 2. Manual assignments are never overwritten by sync or rules.
  if (
    accountRole === "primary_checking" &&
    transactionCountsTowardBalance({ status: txn.status, amount_cents: amountCents }) &&
    assignmentSource !== "manual" &&
    !envelopeId
  ) {
    const matched = matchTransactionToRule(
      {
        counterparty_id: txn.counterpartyId ?? null,
        counterparty_name: txn.counterpartyName ?? null,
        merchant_name: merchantName,
        bank_description: txn.bankDescription ?? null,
      },
      rules,
    );
    if (matched) {
      envelopeId = matched.envelope_id;
      assignmentSource = "rule";
      matchedRuleId = matched.id;
    }
  }

  return db
    .prepare(
      `INSERT INTO mercury_transactions (
        id, account_id, amount_cents, status, kind,
        counterparty_id, counterparty_name, merchant_name, bank_description,
        mercury_category, note, created_at, posted_at, estimated_delivery_date,
        envelope_id, assignment_source, matched_rule_id, raw_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        account_id = excluded.account_id,
        amount_cents = excluded.amount_cents,
        status = excluded.status,
        kind = excluded.kind,
        counterparty_id = excluded.counterparty_id,
        counterparty_name = excluded.counterparty_name,
        merchant_name = excluded.merchant_name,
        bank_description = excluded.bank_description,
        mercury_category = excluded.mercury_category,
        note = excluded.note,
        posted_at = excluded.posted_at,
        estimated_delivery_date = excluded.estimated_delivery_date,
        envelope_id = CASE
          WHEN mercury_transactions.assignment_source = 'manual' THEN mercury_transactions.envelope_id
          WHEN mercury_transactions.envelope_id IS NOT NULL THEN mercury_transactions.envelope_id
          ELSE excluded.envelope_id
        END,
        assignment_source = CASE
          WHEN mercury_transactions.assignment_source = 'manual' THEN mercury_transactions.assignment_source
          WHEN mercury_transactions.envelope_id IS NOT NULL THEN mercury_transactions.assignment_source
          ELSE excluded.assignment_source
        END,
        matched_rule_id = CASE
          WHEN mercury_transactions.assignment_source = 'manual' THEN mercury_transactions.matched_rule_id
          WHEN mercury_transactions.envelope_id IS NOT NULL THEN mercury_transactions.matched_rule_id
          ELSE excluded.matched_rule_id
        END,
        raw_json = excluded.raw_json,
        updated_at = excluded.updated_at`,
    )
    .bind(
      txn.id,
      txn.accountId,
      dollarsToCents(txn.amount),
      txn.status,
      txn.kind ?? null,
      txn.counterpartyId ?? null,
      txn.counterpartyName ?? null,
      merchantName,
      txn.bankDescription ?? null,
      txn.mercuryCategory ?? null,
      txn.note ?? null,
      txn.createdAt,
      txn.postedAt ?? null,
      txn.estimatedDeliveryDate ?? null,
      envelopeId,
      assignmentSource,
      matchedRuleId,
      JSON.stringify(txn),
      nowIso,
    );
}

export interface FullSyncResult {
  accountsSynced: number;
  transactionsSynced: number;
  eventsProcessed: number;
  syncedAt: string;
}

/**
 * Pulls Mercury accounts, recent transactions, and incremental events.
 * Zero network I/O happens inside D1 batch writes.
 */
export async function runFullSync(
  db: D1Database,
  client: MercuryClient,
  now: Date = new Date(),
): Promise<FullSyncResult> {
  const nowIso = now.toISOString();

  // 1. Read local state needed before network calls
  const [existingAccountsRes, rulesRes, cursorRow] = await Promise.all([
    db.prepare("SELECT id, role FROM mercury_accounts").all<{ id: string; role: AccountRole }>(),
    db.prepare("SELECT * FROM merchant_rules WHERE active = 1").all<MerchantRuleRow>(),
    db
      .prepare("SELECT value FROM sync_state WHERE key = 'events_cursor'")
      .first<{ value: string }>(),
  ]);

  const existingRoleById = new Map<string, AccountRole>();
  const assignedRoles = new Set<AccountRole>();
  for (const row of existingAccountsRes.results) {
    existingRoleById.set(row.id, row.role);
    if (row.role !== "ignored") assignedRoles.add(row.role);
  }
  const activeRules = rulesRes.results;

  // 2. Perform all Mercury read-only network I/O before writing to D1
  let accounts: MercuryApiAccount[];
  let transactions: MercuryApiTransaction[];
  let eventsResult: { events: MercuryApiEvent[]; nextCursor: string | null };

  try {
    [accounts, transactions, eventsResult] = await Promise.all([
      client.getAccounts(),
      client.getTransactions({ limit: 100, maxPages: 3 }),
      client.getEvents({ startCursor: cursorRow?.value ?? null, limit: 100, maxPages: 3 }),
    ]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .prepare(
        `INSERT INTO sync_state (key, value, updated_at) VALUES ('last_sync_error', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(message.slice(0, 500), nowIso)
      .run();
    throw err;
  }

  // 3. Read existing assignments for fetched transactions
  const existingAssignments = new Map<
    string,
    { envelope_id: string | null; assignment_source: string | null; matched_rule_id: string | null }
  >();
  if (transactions.length > 0) {
    const existingTxns = await db
      .prepare("SELECT id, envelope_id, assignment_source, matched_rule_id FROM mercury_transactions")
      .all<{
        id: string;
        envelope_id: string | null;
        assignment_source: string | null;
        matched_rule_id: string | null;
      }>();
    for (const row of existingTxns.results) {
      existingAssignments.set(row.id, row);
    }
  }

  // 4. Commit all state updates in atomic D1 batch
  const stmts: D1PreparedStatement[] = [];

  const roleByAccountId = new Map<string, AccountRole>();
  for (const acct of accounts) {
    const role = existingRoleById.get(acct.id) ?? chooseDefaultRole(acct, assignedRoles);
    roleByAccountId.set(acct.id, role);
    stmts.push(
      db
        .prepare(
          `INSERT INTO mercury_accounts (
            id, name, kind, status, role, current_balance_cents, available_balance_cents, last_synced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            kind = excluded.kind,
            status = excluded.status,
            current_balance_cents = excluded.current_balance_cents,
            available_balance_cents = excluded.available_balance_cents,
            last_synced_at = excluded.last_synced_at`,
        )
        .bind(
          acct.id,
          acct.nickname || acct.name,
          acct.kind,
          acct.status,
          role,
          dollarsToCents(acct.currentBalance),
          dollarsToCents(acct.availableBalance),
          nowIso,
        ),
    );
  }

  for (const txn of transactions) {
    const role = roleByAccountId.get(txn.accountId);
    if (!role) continue;
    stmts.push(
      buildTransactionUpsertStatement(
        db,
        txn,
        role,
        activeRules,
        existingAssignments.get(txn.id) ?? null,
        nowIso,
      ),
    );
  }

  for (const ev of eventsResult.events) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO mercury_events (
            id, source, resource_type, resource_id, operation_type,
            resource_version, occurred_at, changed_paths_json,
            merge_patch_json, previous_values_json, processed_at
          ) VALUES (?, 'events_api', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          ev.id,
          ev.resourceType,
          ev.resourceId,
          ev.operationType,
          ev.resourceVersion ?? null,
          ev.occurredAt,
          ev.changedPaths ? JSON.stringify(ev.changedPaths) : null,
          ev.mergePatch ? JSON.stringify(ev.mergePatch) : null,
          ev.previousValues ? JSON.stringify(ev.previousValues) : null,
          nowIso,
        ),
    );
  }

  if (eventsResult.nextCursor) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO sync_state (key, value, updated_at) VALUES ('events_cursor', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(eventsResult.nextCursor, nowIso),
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO sync_state (key, value, updated_at) VALUES ('last_full_sync_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(nowIso, nowIso),
    db.prepare("DELETE FROM sync_state WHERE key = 'last_sync_error'"),
  );

  if (stmts.length > 0) {
    await db.batch(stmts);
  }

  return {
    accountsSynced: accounts.length,
    transactionsSynced: transactions.length,
    eventsProcessed: eventsResult.events.length,
    syncedAt: nowIso,
  };
}

/**
 * Shared idempotent event handler used by both Mercury Webhooks (push) and Events API (pull).
 * Hydrates full transaction details from Mercury when a transaction event arrives so
 * merchant rules have access to counterpartyName, merchant, and accountId.
 */
export async function applyMercuryEvent(
  db: D1Database,
  client: MercuryClient,
  event: MercuryApiEvent,
  source: "events_api" | "webhook",
  now: Date = new Date(),
): Promise<{ applied: boolean; deduplicated: boolean }> {
  const existing = await db
    .prepare("SELECT id FROM mercury_events WHERE id = ?")
    .bind(event.id)
    .first<{ id: string }>();

  if (existing) {
    return { applied: false, deduplicated: true };
  }

  const nowIso = now.toISOString();
  const stmts: D1PreparedStatement[] = [];

  if (event.resourceType === "transaction") {
    const [fullTxn, rulesRes, existingTxn] = await Promise.all([
      client.getTransaction(event.resourceId),
      db.prepare("SELECT * FROM merchant_rules WHERE active = 1").all<MerchantRuleRow>(),
      db
        .prepare(
          "SELECT id, envelope_id, assignment_source, matched_rule_id FROM mercury_transactions WHERE id = ?",
        )
        .bind(event.resourceId)
        .first<{
          id: string;
          envelope_id: string | null;
          assignment_source: string | null;
          matched_rule_id: string | null;
        }>(),
    ]);

    if (fullTxn) {
      // Ensure parent account exists before inserting transaction
      let acct = await db
        .prepare("SELECT id, role FROM mercury_accounts WHERE id = ?")
        .bind(fullTxn.accountId)
        .first<{ id: string; role: AccountRole }>();
      if (!acct) {
        await runFullSync(db, client, now);
        acct = await db
          .prepare("SELECT id, role FROM mercury_accounts WHERE id = ?")
          .bind(fullTxn.accountId)
          .first<{ id: string; role: AccountRole }>();
      }
      stmts.push(
        buildTransactionUpsertStatement(
          db,
          fullTxn,
          acct?.role ?? "ignored",
          rulesRes.results,
          existingTxn ?? null,
          nowIso,
        ),
      );
    } else if (existingTxn && event.mergePatch) {
      const patch = event.mergePatch;
      const amountCents =
        typeof patch.amount === "number" ? dollarsToCents(patch.amount) : null;
      const status = typeof patch.status === "string" ? patch.status : null;
      const postedAt = typeof patch.postedAt === "string" ? patch.postedAt : null;

      stmts.push(
        db
          .prepare(
            `UPDATE mercury_transactions
             SET amount_cents = COALESCE(?, amount_cents),
                 status = COALESCE(?, status),
                 posted_at = COALESCE(?, posted_at),
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(amountCents, status, postedAt, nowIso, event.resourceId),
      );
    }
  } else if (
    (event.resourceType === "checkingAccount" || event.resourceType === "savingsAccount") &&
    event.mergePatch
  ) {
    const patch = event.mergePatch;
    const currentCents =
      typeof patch.currentBalance === "number" ? dollarsToCents(patch.currentBalance) : null;
    const availableCents =
      typeof patch.availableBalance === "number" ? dollarsToCents(patch.availableBalance) : null;

    if (currentCents !== null || availableCents !== null) {
      stmts.push(
        db
          .prepare(
            `UPDATE mercury_accounts
             SET current_balance_cents = COALESCE(?, current_balance_cents),
                 available_balance_cents = COALESCE(?, available_balance_cents),
                 last_synced_at = ?
             WHERE id = ?`,
          )
          .bind(currentCents, availableCents, nowIso, event.resourceId),
      );
    }
  }

  stmts.push(
    db
      .prepare(
        `INSERT OR IGNORE INTO mercury_events (
          id, source, resource_type, resource_id, operation_type,
          resource_version, occurred_at, changed_paths_json,
          merge_patch_json, previous_values_json, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        event.id,
        source,
        event.resourceType,
        event.resourceId,
        event.operationType,
        event.resourceVersion ?? null,
        event.occurredAt,
        event.changedPaths ? JSON.stringify(event.changedPaths) : null,
        event.mergePatch ? JSON.stringify(event.mergePatch) : null,
        event.previousValues ? JSON.stringify(event.previousValues) : null,
        nowIso,
      ),
  );

  await db.batch(stmts);
  return { applied: true, deduplicated: false };
}
