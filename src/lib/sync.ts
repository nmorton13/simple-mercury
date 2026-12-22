import { commit, readRevision, isConflict } from "./revision.ts";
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
  if (
    kind === "checking" &&
    account.status === "active" &&
    !assignedRoles.has("primary_checking")
  ) {
    assignedRoles.add("primary_checking");
    return "primary_checking";
  }
  if (
    kind === "savings" &&
    account.status === "active" &&
    !assignedRoles.has("protected_savings")
  ) {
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
  nowIso: string,
): D1PreparedStatement {
  const merchantName = extractMerchantName(txn);
  // Conflict clauses below preserve persisted assignments, including manual NULL.
  let envelopeId: string | null = null;
  let assignmentSource: string | null = null;
  let matchedRuleId: string | null = null;

  const amountCents = dollarsToCents(txn.amount);

  // Invariants:
  // 1. Only primary_checking transactions that affect balances match Checking envelopes
  //    (Savings, pending deposits, and cancelled/failed transactions stay unassigned).
  // 2. Manual assignments are never overwritten by sync or rules.
  if (
    accountRole === "primary_checking" &&
    transactionCountsTowardBalance({ status: txn.status, amount_cents: amountCents })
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
      "{}", // The normalized columns are sufficient; do not retain the entire bank payload.
      nowIso,
    );
}

export interface FullSyncResult {
  accountsSynced: number;
  transactionsSynced: number;
  eventsProcessed: number;
  syncedAt: string;
  complete: boolean;
}

const validText = (v: unknown): v is string => typeof v === "string" && !!v.trim();
export function validEvent(ev: MercuryApiEvent): boolean {
  return (
    !!ev &&
    [ev.id, ev.resourceId, ev.resourceType, ev.operationType, ev.occurredAt].every(validText) &&
    (ev.resourceVersion == null || Number.isSafeInteger(ev.resourceVersion))
  );
}

function accountSnapshot(accounts: MercuryApiAccount[]) {
  const ids = new Set<string>();
  return JSON.stringify(
    accounts
      .map((a) => {
        if (![a.id, a.kind, a.status, a.nickname || a.name].every(validText) || ids.has(a.id)) {
          throw new Error("Invalid account response");
        }
        ids.add(a.id);
        return [
          a.id,
          a.kind,
          a.status,
          dollarsToCents(a.currentBalance),
          dollarsToCents(a.availableBalance),
        ];
      })
      .sort(),
  );
}

function state(db: D1Database, key: string, value: string, at: string) {
  return db
    .prepare(
      `INSERT INTO sync_state (key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    )
    .bind(key, value, at);
}

// A stable account endpoint can still lag the transaction endpoint. Compare the
// checking movement against the changed subset (including newly hydrated rows).
// A mismatch is not proof of an error (e.g. bank holds); require another full
// observation before using it as spendable cash. Never invent a bank balance.
async function checkingDiscrepancy(
  db: D1Database,
  previous: { id: string; available_balance_cents: number } | undefined,
  accounts: MercuryApiAccount[],
  transactions: Map<string, MercuryApiTransaction>,
) {
  if (!previous) return 0;
  const account = accounts.find((a) => a.id === previous.id)!;
  const old = await db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS total FROM mercury_transactions
    WHERE account_id=? AND id IN (SELECT value FROM json_each(?))
    AND (status='sent' OR (status='pending' AND amount_cents<0))`,
    )
    .bind(previous.id, JSON.stringify([...transactions.keys()]))
    .first<{ total: number }>();
  let net = -(old?.total ?? 0);
  for (const t of transactions.values()) {
    if (t.accountId !== previous.id) continue;
    const amount = dollarsToCents(t.amount);
    if (transactionCountsTowardBalance({ status: t.status, amount_cents: amount })) net += amount;
  }
  return dollarsToCents(account.availableBalance) - previous.available_balance_cents - net;
}

// Both delivery paths reconcile authoritative resources, never delayed balance
// patches. Read accounts on either side of the fetch to detect movement mid-sync.
async function reconcile(
  db: D1Database,
  client: MercuryClient,
  now: Date,
  revision: number,
  delivery?: { event: MercuryApiEvent; source: "events_api" | "webhook" },
): Promise<FullSyncResult> {
  const at = now.toISOString();
  const existing = await db
    .prepare("SELECT id, role, available_balance_cents FROM mercury_accounts")
    .all<{ id: string; role: AccountRole; available_balance_cents: number }>();
  const roles = new Map(existing.results.map((a) => [a.id, a.role]));
  const assigned = new Set(roles.values());
  const rules = await db
    .prepare(
      `SELECT r.* FROM merchant_rules r JOIN envelopes e ON r.envelope_id=e.id
    WHERE r.active=1 AND e.archived_at IS NULL AND e.account_role='primary_checking'`,
    )
    .all<MerchantRuleRow>();
  const cursor = await db
    .prepare("SELECT value FROM sync_state WHERE key='events_cursor'")
    .first<{ value: string }>();
  const accounts = await client.getAccounts();
  const snapshot = accountSnapshot(accounts);
  const currentRoles = new Map<string, AccountRole>();
  const writes: D1PreparedStatement[] = [];
  for (const a of accounts) {
    const role = roles.get(a.id) ?? chooseDefaultRole(a, assigned);
    if (
      role !== "ignored" &&
      (a.status !== "active" ||
        a.kind.toLowerCase() !== (role === "primary_checking" ? "checking" : "savings"))
    )
      throw new Error("Inactive budget account");
    currentRoles.set(a.id, role);
    writes.push(
      db
        .prepare(
          `INSERT INTO mercury_accounts
      (id,name,kind,status,role,current_balance_cents,available_balance_cents,last_synced_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,
      status=excluded.status,current_balance_cents=excluded.current_balance_cents,
      available_balance_cents=excluded.available_balance_cents,last_synced_at=excluded.last_synced_at`,
        )
        .bind(
          a.id,
          a.nickname || a.name,
          a.kind,
          a.status,
          role,
          dollarsToCents(a.currentBalance),
          dollarsToCents(a.availableBalance),
          at,
        ),
    );
  }
  if (
    !assigned.has("primary_checking") ||
    existing.results.some((a) => a.role !== "ignored" && !currentRoles.has(a.id))
  ) {
    throw new Error("Missing budget account");
  }
  // Bound detail calls to fit Worker subrequest limits. A partial page sequence
  // cannot enable funding. Webhook deliveries never advance the pull cursor.
  const page = delivery
    ? { events: [delivery.event], nextCursor: null, hasMore: false }
    : await client.getEvents({ startCursor: cursor?.value ?? null, limit: 25, maxPages: 1 });
  if (!page.events.every(validEvent)) throw new Error("Invalid event");
  const byId = new Map(page.events.map((e) => [e.id, e]));
  if (byId.size) {
    const seen = await db
      .prepare(
        `SELECT id FROM mercury_events WHERE id IN (${Array(byId.size).fill("?").join(",")})`,
      )
      .bind(...byId.keys())
      .all<{ id: string }>();
    for (const row of seen.results) byId.delete(row.id);
  }
  const recent = await client.getTransactions({ limit: 100, maxPages: 3 });
  const txns = new Map(recent.map((t) => [t.id, t]));
  const repairs = await db
    .prepare("SELECT resource_id FROM pending_reconciliation LIMIT 11")
    .all<{ resource_id: string }>();
  const details = new Set<string>();
  if (!delivery)
    for (const { resource_id } of repairs.results.slice(0, 10)) {
      details.add(resource_id);
      writes.push(
        db.prepare("DELETE FROM pending_reconciliation WHERE resource_id=?").bind(resource_id),
      );
    }
  for (const ev of byId.values()) {
    if (ev.resourceType === "transaction") details.add(ev.resourceId);
    if (
      ["checkingAccount", "savingsAccount"].includes(ev.resourceType) &&
      !currentRoles.has(ev.resourceId)
    ) {
      throw new Error("Missing event account");
    }
  }
  await Promise.all(
    [...details].map(async (id) => {
      const t = await client.getTransaction(id);
      if (!t || t.id !== id) throw new Error("Transaction reconciliation incomplete");
      txns.set(id, t);
    }),
  );
  for (const t of txns.values()) {
    const role = currentRoles.get(t.accountId);
    if (!role || ![t.id, t.createdAt, t.status].every(validText))
      throw new Error("Invalid transaction");
    writes.push(buildTransactionUpsertStatement(db, t, role, rules.results, at));
  }
  if (snapshot !== accountSnapshot(await client.getAccounts()))
    throw new Error("Balances changed during sync");
  for (const ev of byId.values()) {
    writes.push(
      db
        .prepare(
          `INSERT INTO mercury_events
      (id,source,resource_type,resource_id,operation_type,resource_version,occurred_at,processed_at)
      VALUES (?,?,?,?,?,?,?,?)`,
        )
        .bind(
          ev.id,
          delivery?.source ?? "events_api",
          ev.resourceType,
          ev.resourceId,
          ev.operationType,
          ev.resourceVersion ?? null,
          ev.occurredAt,
          at,
        ),
    );
  }
  if (page.nextCursor) writes.push(state(db, "events_cursor", page.nextCursor, at));
  // A repair may also appear in recent transactions before its queue turn.
  // Exclude historical rehydrations from both sides of the movement comparison,
  // but never suppress a newly delivered event for the same transaction.
  const movements = new Map(txns);
  if (repairs.results.length) {
    const live = new Set(
      [...byId.values()].filter((e) => e.resourceType === "transaction").map((e) => e.resourceId),
    );
    const historical = await db
      .prepare(
        `SELECT resource_id FROM pending_reconciliation
      WHERE resource_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify([...txns.keys()]))
      .all<{ resource_id: string }>();
    for (const { resource_id } of historical.results)
      if (!live.has(resource_id)) movements.delete(resource_id);
  }
  const delta = await checkingDiscrepancy(
    db,
    existing.results.find((a) => a.role === "primary_checking"),
    accounts,
    movements,
  );
  // Carry an unmatched movement across requests: immediately pressing Sync again
  // must not certify the same lagging account. A complementary update cancels it.
  const pending = await db
    .prepare("SELECT value,updated_at FROM sync_state WHERE key='checking_discrepancy'")
    .first<{ value: string; updated_at: string }>();
  const discrepancy = Number(pending?.value ?? 0) + delta;
  // Require a separate clean pull after the final repair batch.
  const caughtUp = !page.hasMore && repairs.results.length === 0;
  const confirmedHold =
    !delivery &&
    caughtUp &&
    delta === 0 &&
    pending &&
    now.getTime() - Date.parse(pending.updated_at) >= 300_000;
  const matched = discrepancy === 0 || !!confirmedHold;
  if (matched && pending)
    writes.push(db.prepare("DELETE FROM sync_state WHERE key='checking_discrepancy'"));
  if (!matched && delta !== 0)
    writes.push(state(db, "checking_discrepancy", String(discrepancy), at));
  const complete = matched && caughtUp;
  if (!matched) {
    writes.push(
      state(
        db,
        "last_sync_error",
        "Checking and transaction changes do not yet agree. Retry sync in five minutes.",
        at,
      ),
    );
  } else if (!delivery) {
    if (complete)
      writes.push(
        state(db, "last_full_sync_at", at, at),
        db.prepare("DELETE FROM sync_state WHERE key='last_sync_error'"),
      );
    else
      writes.push(
        state(
          db,
          "last_sync_error",
          "Catching up on Mercury history. Sync again before funding.",
          at,
        ),
      );
  }
  await commit(db, revision, writes);
  return {
    accountsSynced: accounts.length,
    transactionsSynced: txns.size,
    eventsProcessed: byId.size,
    syncedAt: at,
    complete,
  };
}

async function synchronize(
  db: D1Database,
  client: MercuryClient,
  now: Date,
  delivery?: { event: MercuryApiEvent; source: "events_api" | "webhook" },
) {
  for (let attempt = 0; ; attempt++) {
    const revision = await readRevision(db);
    try {
      return await reconcile(db, client, now, revision, delivery);
    } catch (err) {
      if (isConflict(err)) {
        if (attempt < 1) continue;
        throw err;
      }
      // Do not expose bank responses or overwrite a newer successful snapshot.
      await commit(db, revision, [
        state(
          db,
          "last_sync_error",
          "Reconciliation failed. Sync again before funding.",
          now.toISOString(),
        ),
      ]);
      throw err;
    }
  }
}

export function runFullSync(db: D1Database, client: MercuryClient, now = new Date()) {
  return synchronize(db, client, now);
}

export async function applyMercuryEvent(
  db: D1Database,
  client: MercuryClient,
  event: MercuryApiEvent,
  source: "events_api" | "webhook",
  now = new Date(),
) {
  if (!validEvent(event)) throw new Error("Invalid event");
  if (await db.prepare("SELECT id FROM mercury_events WHERE id=?").bind(event.id).first()) {
    return { applied: false, deduplicated: true };
  }
  const result = await synchronize(db, client, now, { event, source });
  return { applied: result.eventsProcessed > 0, deduplicated: result.eventsProcessed === 0 };
}
