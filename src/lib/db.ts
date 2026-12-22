import { InputError, validBudgetDate } from "./validation.ts";
import { commit, readRevision } from "./revision.ts";
import {
  computeDripAmountCents,
  firstRunOnOrAfter,
  nextRunDateIso,
  summarizeSchedule,
  todayIsoDate,
} from "./drips.ts";
import {
  buildTransferEntries,
  computeEnvelopeBalance,
  transactionCountsTowardBalance,
  computeSafeToSpend,
  PROTECTED_GOALS_DEFAULT_ID,
} from "./ledger.ts";
import { inferRuleForTransaction, matchTransactionToRule, normalizeMerchantText } from "./rules.ts";
import type {
  AccountRole,
  DripCadence,
  DripMode,
  DripScheduleRow,
  EnvelopeKind,
  EnvelopeRow,
  EnvelopeSummary,
  MerchantRuleRow,
  MercuryAccountRow,
  MercuryTransactionRow,
  RuleMatchType,
} from "./types.ts";

export async function getDashboardData(db: D1Database, today: string = todayIsoDate()) {
  const snapshot = await readRevision(db);
  const [accountsRes, envelopesRes, ledgerRes, schedulesRes, txnsRes, syncRes] = await Promise.all([
    db
      .prepare("SELECT * FROM mercury_accounts ORDER BY kind ASC, name ASC")
      .all<MercuryAccountRow>(),
    db
      .prepare(
        "SELECT * FROM envelopes WHERE archived_at IS NULL ORDER BY sort_order ASC, created_at ASC",
      )
      .all<EnvelopeRow>(),
    db
      .prepare(
        "SELECT envelope_id, SUM(delta_cents) AS total FROM ledger_entries GROUP BY envelope_id",
      )
      .all<{ envelope_id: string; total: number }>(),
    db.prepare("SELECT * FROM drip_schedules WHERE archived_at IS NULL").all<DripScheduleRow>(),
    db
      .prepare(
        "SELECT id,account_id,amount_cents,status,kind,counterparty_id,counterparty_name,merchant_name,bank_description,mercury_category,note,created_at,posted_at,estimated_delivery_date,envelope_id,assignment_source FROM mercury_transactions ORDER BY created_at DESC,id DESC LIMIT 200",
      )
      .all<MercuryTransactionRow>(),
    db.prepare("SELECT key, value, updated_at FROM sync_state").all<{
      key: string;
      value: string;
      updated_at: string;
    }>(),
  ]);

  const checking = accountsRes.results.find((a) => a.role === "primary_checking") ?? null;
  const savings = accountsRes.results.find((a) => a.role === "protected_savings") ?? null;

  const ledgerMap = new Map<string, number>();
  for (const row of ledgerRes.results) {
    ledgerMap.set(row.envelope_id, row.total ?? 0);
  }

  const scheduleByEnvelope = new Map<string, DripScheduleRow>();
  for (const sched of schedulesRes.results) {
    scheduleByEnvelope.set(sched.envelope_id, sched);
  }

  const totals = await db
    .prepare(
      `SELECT envelope_id, SUM(amount_cents) AS total
    FROM mercury_transactions WHERE envelope_id IS NOT NULL
    AND (status = 'sent' OR (status = 'pending' AND amount_cents < 0)) GROUP BY envelope_id`,
    )
    .all<{ envelope_id: string; total: number }>();
  const txnsByEnvelope = new Map(totals.results.map((row) => [row.envelope_id, row.total]));

  const checkingEnvelopes: EnvelopeSummary[] = [];
  const protectedGoals: EnvelopeSummary[] = [];
  for (const env of envelopesRes.results) {
    if (env.account_role !== "primary_checking" && env.account_role !== "protected_savings") {
      continue;
    }
    const allocated = ledgerMap.get(env.id) ?? 0;
    const spent = txnsByEnvelope.get(env.id) ?? 0;
    const bal = {
      allocated_cents: allocated,
      spent_cents: spent,
      balance_cents: allocated + spent,
    };
    const sched = scheduleByEnvelope.get(env.id) ?? null;
    const summary: EnvelopeSummary = {
      ...env,
      balance_cents: bal.balance_cents,
      allocated_cents: bal.allocated_cents,
      spent_cents: bal.spent_cents,
      schedule: sched ? { ...sched, ...summarizeSchedule(sched, bal.balance_cents, today) } : null,
    };
    if (env.account_role === "protected_savings") {
      protectedGoals.push(summary);
    } else {
      checkingEnvelopes.push(summary);
    }
  }

  const checkingPendingTxns = checking
    ? (
        await db
          .prepare(
            "SELECT status, amount_cents FROM mercury_transactions WHERE account_id = ? AND status = 'pending'",
          )
          .bind(checking.id)
          .all<{ status: string; amount_cents: number }>()
      ).results
    : [];

  const safeToSpend = computeSafeToSpend({
    checkingAvailableCents: checking?.available_balance_cents ?? 0,
    checkingCurrentCents: checking?.current_balance_cents ?? 0,
    envelopeBalancesCents: checkingEnvelopes.map((e) => e.balance_cents),
    checkingTransactions: checkingPendingTxns,
    protectedGoalBalancesCents: protectedGoals.map((g) => g.balance_cents),
    savingsAvailableCents: savings?.available_balance_cents ?? 0,
  });

  const syncMeta: Record<string, string> = {};
  for (const row of syncRes.results) {
    syncMeta[row.key] = row.value;
  }

  const accountById = new Map<string, MercuryAccountRow>();
  for (const a of accountsRes.results) {
    accountById.set(a.id, a);
  }

  const envelopeNameById = new Map<string, { name: string; color: string }>();
  for (const env of envelopesRes.results) {
    envelopeNameById.set(env.id, { name: env.name, color: env.color });
  }

  const activity = txnsRes.results.map((t) => {
    const acct = accountById.get(t.account_id);
    return {
      id: t.id,
      account_id: t.account_id,
      account_name: acct?.name ?? null,
      account_role: acct?.role ?? "ignored",
      amount_cents: t.amount_cents,
      status: t.status,
      kind: t.kind,
      counterparty_id: t.counterparty_id,
      counterparty_name: t.counterparty_name,
      merchant_name: t.merchant_name,
      bank_description: t.bank_description,
      mercury_category: t.mercury_category,
      note: t.note,
      created_at: t.created_at,
      posted_at: t.posted_at,
      estimated_delivery_date: t.estimated_delivery_date,
      envelope_id: t.envelope_id,
      envelope_name: t.envelope_id ? (envelopeNameById.get(t.envelope_id)?.name ?? null) : null,
      envelope_color: t.envelope_id ? (envelopeNameById.get(t.envelope_id)?.color ?? null) : null,
      assignment_source: t.assignment_source,
    };
  });

  if ((await readRevision(db)) !== snapshot) throw new Error("budget_conflict");
  const age = Date.now() - Date.parse(syncMeta.last_full_sync_at ?? "");
  const fresh = !!checking && !syncMeta.last_sync_error && age >= 0 && age <= 25 * 3600000;
  return {
    today,
    accounts: accountsRes.results,
    checking,
    savings,
    safe_to_spend: safeToSpend,
    envelopes: checkingEnvelopes,
    protected_goals: protectedGoals,
    activity,
    sync: {
      fresh,
      last_full_sync_at: syncMeta.last_full_sync_at ?? null,
      last_drip_run_date: syncMeta.last_drip_run_date ?? null,
      last_sync_error: syncMeta.last_sync_error ?? null,
    },
  };
}

type EnvelopeInput = {
  name: string;
  account_role?: AccountRole;
  kind?: EnvelopeKind;
  color?: string;
  target_cents?: number | null;
  target_date?: string | null;
  due_day?: number | null;
  initial_amount_cents?: number;
};

async function prepareEnvelope(db: D1Database, input: EnvelopeInput) {
  const name = input.name.trim();
  if (!name) throw new InputError("Envelope name is required.");

  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const accountRole: AccountRole =
    input.account_role === "protected_savings" ? "protected_savings" : "primary_checking";
  const kind: EnvelopeKind =
    accountRole === "protected_savings" ? "goal" : input.kind === "goal" ? "goal" : "expense";
  const color =
    input.color?.trim() ||
    (accountRole === "protected_savings" ? "#1d4ed8" : kind === "goal" ? "#0369a1" : "#0f766e");
  const targetCents =
    typeof input.target_cents === "number" &&
    Number.isSafeInteger(input.target_cents) &&
    input.target_cents > 0
      ? input.target_cents
      : null;

  const maxSort = await db
    .prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM envelopes")
    .first<{ m: number }>();

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO envelopes (
          id, account_role, kind, name, color, target_cents, target_date, due_day, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        accountRole,
        kind,
        name,
        color,
        targetCents,
        input.target_date?.trim() || null,
        input.due_day ?? null,
        (maxSort?.m ?? -1) + 1,
        nowIso,
        nowIso,
      ),
  ];

  if (
    typeof input.initial_amount_cents === "number" &&
    Number.isSafeInteger(input.initial_amount_cents) &&
    input.initial_amount_cents > 0
  ) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO ledger_entries (
            id, transfer_group_id, envelope_id, entry_type, delta_cents, note, created_at
          ) VALUES (?, ?, ?, 'manual_transfer', ?, 'Initial funding', ?)`,
        )
        .bind(crypto.randomUUID(), crypto.randomUUID(), id, input.initial_amount_cents, nowIso),
    );
  }

  return { id, stmts };
}

export async function createEnvelope(db: D1Database, input: EnvelopeInput & { request_id?: string }) {
  const revision = await readRevision(db);
  const payload = JSON.stringify([
    input.name.trim(),
    input.account_role,
    input.kind,
    input.color,
    input.target_cents,
    input.target_date,
    input.due_day,
    input.initial_amount_cents,
  ]);
  if (input.request_id) {
    const prior = await db
      .prepare("SELECT payload,envelope_id FROM envelope_requests WHERE request_id=?")
      .bind(input.request_id)
      .first<{ payload: string; envelope_id: string }>();
    if (prior) {
      if (prior.payload !== payload) throw new InputError("Envelope request already used.");
      return { id: prior.envelope_id };
    }
  }
  const { id, stmts } = await prepareEnvelope(db, input);
  if (input.request_id)
    stmts.push(
      db.prepare("INSERT INTO envelope_requests VALUES (?,?,?)").bind(input.request_id, payload, id),
    );
  await commit(db, revision, stmts);
  return { id };
}

export async function updateEnvelope(
  db: D1Database,
  id: string,
  input: {
    name?: string;
    kind?: EnvelopeKind;
    color?: string;
    target_cents?: number | null;
    target_date?: string | null;
    due_day?: number | null;
  },
): Promise<boolean> {
  const revision = await readRevision(db);
  const existing = await db
    .prepare("SELECT * FROM envelopes WHERE id = ? AND archived_at IS NULL")
    .bind(id)
    .first<EnvelopeRow>();
  if (!existing) return false;

  const nowIso = new Date().toISOString();
  const target = input.target_cents !== undefined ? input.target_cents : existing.target_cents;
  const deadline = input.target_date !== undefined ? input.target_date : existing.target_date;
  const writes = [
    db
      .prepare(
        `UPDATE envelopes
       SET name = ?, kind = ?, color = ?, target_cents = ?, target_date = ?, due_day = ?, updated_at = ?
       WHERE id = ?`,
      )
      .bind(
        input.name?.trim() || existing.name,
        existing.account_role === "protected_savings" ? "goal" : (input.kind ?? existing.kind),
        input.color?.trim() || existing.color,
        target,
        deadline,
        input.due_day !== undefined ? input.due_day : existing.due_day,
        nowIso,
        id,
      ),
  ];
  if (input.target_cents !== undefined || input.target_date !== undefined) {
    const schedule = await db
      .prepare("SELECT * FROM drip_schedules WHERE envelope_id = ? AND archived_at IS NULL")
      .bind(id)
      .first<DripScheduleRow>();
    // A fixed schedule only follows the goal amount when its cap is enabled.
    const byDate = schedule?.mode === "target_date";
    if (schedule && (byDate || (schedule.stop_at_target === 1 && schedule.target_cents !== null))) {
      if (target === null || (byDate && deadline === null)) {
        throw new InputError("Change or remove auto-funding before clearing its required target.");
      }
      writes.push(
        db
          .prepare("UPDATE drip_schedules SET target_cents=?, target_date=?, updated_at=? WHERE id=?")
          .bind(target, byDate ? deadline : schedule.target_date, nowIso, schedule.id),
      );
    }
  }
  await commit(db, revision, writes);
  return true;
}

/**
 * Full lifecycle cascade for archiving an envelope:
 * - Releases positive remaining balance back to Safe-to-Spend via an archive_release ledger entry
 * - Pauses any drip schedules on the envelope
 * - Disables merchant rules pointing to the envelope
 * - Preserves historical ledger entries and transactions
 */
export async function archiveEnvelope(db: D1Database, id: string): Promise<boolean> {
  const revision = await readRevision(db);
  const existing = await db
    .prepare("SELECT * FROM envelopes WHERE id = ? AND archived_at IS NULL")
    .bind(id)
    .first<EnvelopeRow>();
  if (!existing) return false;

  const [ledgerRow, txnsRes] = await Promise.all([
    db
      .prepare(
        "SELECT COALESCE(SUM(delta_cents), 0) AS total FROM ledger_entries WHERE envelope_id = ?",
      )
      .bind(id)
      .first<{ total: number }>(),
    db
      .prepare("SELECT status, amount_cents FROM mercury_transactions WHERE envelope_id = ?")
      .bind(id)
      .all<{ status: string; amount_cents: number }>(),
  ]);

  const bal = computeEnvelopeBalance({
    id,
    ledgerDeltaCents: ledgerRow?.total ?? 0,
    assignedTransactions: txnsRes.results,
  });

  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [
    db
      .prepare("UPDATE envelopes SET archived_at = ?, updated_at = ? WHERE id = ?")
      .bind(nowIso, nowIso, id),
    db
      .prepare("UPDATE drip_schedules SET active = 0, updated_at = ? WHERE envelope_id = ?")
      .bind(nowIso, id),
    db
      .prepare("UPDATE merchant_rules SET active = 0, updated_at = ? WHERE envelope_id = ?")
      .bind(nowIso, id),
  ];

  if (bal.balance_cents > 0) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO ledger_entries (
            id, transfer_group_id, envelope_id, entry_type, delta_cents, note, created_at
          ) VALUES (?, ?, ?, 'archive_release', ?, 'Released to Safe-to-Spend on archive', ?)`,
        )
        .bind(crypto.randomUUID(), crypto.randomUUID(), id, -bal.balance_cents, nowIso),
    );
  }

  await commit(db, revision, stmts);
  return true;
}

async function prepareDefaultProtectedGoal(db: D1Database) {
  const existing = await db
    .prepare(
      `SELECT id FROM envelopes
       WHERE account_role = 'protected_savings' AND archived_at IS NULL
       ORDER BY sort_order ASC, created_at ASC LIMIT 1`,
    )
    .first<{ id: string }>();
  if (existing) return { id: existing.id, stmts: [] };

  return prepareEnvelope(db, {
    name: "Protected Savings",
    account_role: "protected_savings",
    kind: "goal",
    color: "#1d4ed8",
  });
}

export async function executeVirtualTransfer(
  db: D1Database,
  input: {
    from_id: string;
    to_id: string;
    amount_cents: number;
    note?: string;
    request_id?: string;
  },
): Promise<{ transfer_group_id: string }> {
  const revision = await readRevision(db);
  const payload = JSON.stringify([
    input.from_id,
    input.to_id,
    input.amount_cents,
    input.note?.trim() || null,
  ]);
  if (input.request_id) {
    const prior = await db
      .prepare("SELECT payload,transfer_group_id FROM transfer_requests WHERE request_id=?")
      .bind(input.request_id)
      .first<{ payload: string; transfer_group_id: string }>();
    if (prior) {
      if (prior.payload !== payload) throw new InputError("Transfer request already used.");
      return { transfer_group_id: prior.transfer_group_id };
    }
  }
  // Resolve the placeholder once. No insert happens until both legs validate.
  const goal = [input.from_id, input.to_id].includes(PROTECTED_GOALS_DEFAULT_ID)
    ? await prepareDefaultProtectedGoal(db)
    : null;
  const resolve = (id: string) => (goal && id === PROTECTED_GOALS_DEFAULT_ID ? goal.id : id);
  const built = buildTransferEntries({
    fromId: resolve(input.from_id),
    toId: resolve(input.to_id),
    amountCents: input.amount_cents,
  });
  if (!built.ok) {
    throw new InputError(built.error);
  }

  for (const entry of built.entries) {
    if (goal?.stmts.length && entry.envelope_id === goal.id) continue;
    const exists = await db
      .prepare("SELECT id FROM envelopes WHERE id = ? AND archived_at IS NULL")
      .bind(entry.envelope_id)
      .first<{ id: string }>();
    if (!exists) {
      throw new InputError(`Envelope not found: ${entry.envelope_id}`);
    }
  }

  const groupId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const stmts = built.entries.map((entry) =>
    db
      .prepare(
        `INSERT INTO ledger_entries (
          id, transfer_group_id, envelope_id, entry_type, delta_cents, note, created_at
        ) VALUES (?, ?, ?, 'manual_transfer', ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        groupId,
        entry.envelope_id,
        entry.delta_cents,
        input.note?.trim() || null,
        nowIso,
      ),
  );

  if (goal) stmts.unshift(...goal.stmts);
  if (input.request_id)
    stmts.push(
      db
        .prepare("INSERT INTO transfer_requests VALUES (?,?,?)")
        .bind(input.request_id, payload, groupId),
    );
  await commit(db, revision, stmts);
  return { transfer_group_id: groupId };
}

export interface TransactionFilters {
  envelopeId?: string | null;
  accountRole?: string | null;
  search?: string | null;
  since?: string | null;
  until?: string | null;
  direction?: string | null;
  needsGoal?: boolean;
}

function transactionWhere(options: TransactionFilters) {
  const where: string[] = [];
  const binds: unknown[] = [];

  if (options.envelopeId === "unassigned") {
    where.push("t.envelope_id IS NULL");
  } else if (options.envelopeId) {
    where.push("t.envelope_id = ?");
    binds.push(options.envelopeId);
  }

  if (options.accountRole) {
    where.push("a.role = ?");
    binds.push(options.accountRole);
  }

  // The date people see is the posted date, or the created date until it posts.
  if (options.since) {
    where.push("COALESCE(t.posted_at, t.created_at) >= ?");
    binds.push(options.since);
  }
  if (options.until) {
    where.push("COALESCE(t.posted_at, t.created_at) < ?");
    binds.push(options.until);
  }

  if (options.direction === "in") where.push("t.amount_cents > 0");
  if (options.direction === "out") where.push("t.amount_cents < 0");

  // Same rule as needsGoal() in public/goals.js.
  if (options.needsGoal) {
    where.push(
      "a.role = 'primary_checking' AND t.amount_cents < 0 AND t.status IN ('sent','pending') AND t.envelope_id IS NULL AND t.assignment_source IS NULL",
    );
  }

  if (options.search?.trim()) {
    const pattern = `%${options.search.trim().toLowerCase()}%`;
    where.push(
      "(LOWER(COALESCE(t.merchant_name, '')) LIKE ? OR LOWER(COALESCE(t.counterparty_name, '')) LIKE ? OR LOWER(COALESCE(t.bank_description, '')) LIKE ? OR LOWER(COALESCE(t.note, '')) LIKE ?)",
    );
    binds.push(pattern, pattern, pattern, pattern);
  }

  return { where, binds };
}

/**
 * Totals for every matching transaction, not just one page. Money counts as it does toward
 * balances (sent, or a pending debit), and moves between your own accounts are left out.
 */
export async function summarizeTransactions(db: D1Database, options: TransactionFilters = {}) {
  const { where, binds } = transactionWhere(options);
  const counts =
    "(t.status = 'sent' OR (t.status = 'pending' AND t.amount_cents < 0)) AND COALESCE(t.kind, '') <> 'internalTransfer'";
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN ${counts} AND t.amount_cents < 0 THEN -t.amount_cents END), 0) AS out_cents,
              COALESCE(SUM(CASE WHEN ${counts} AND t.amount_cents > 0 THEN t.amount_cents END), 0) AS in_cents
       FROM mercury_transactions t
       JOIN mercury_accounts a ON a.id = t.account_id
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}`,
    )
    .bind(...binds)
    .first<{ count: number; out_cents: number; in_cents: number }>();
  return row ?? { count: 0, out_cents: 0, in_cents: 0 };
}

export async function listTransactions(
  db: D1Database,
  options: TransactionFilters & {
    limit?: number;
    before?: string | null;
    beforeId?: string | null;
  } = {},
) {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const { where, binds } = transactionWhere(options);

  if (options.before && options.beforeId) {
    where.push("(t.created_at,t.id) < (?,?)");
    binds.push(options.before, options.beforeId);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  binds.push(limit);

  const res = await db
    .prepare(
      `SELECT t.id, t.account_id, a.name AS account_name, a.role AS account_role,
              t.amount_cents, t.status, t.kind, t.counterparty_id, t.counterparty_name,
              t.merchant_name, t.bank_description, t.mercury_category, t.note,
              t.created_at, t.posted_at, t.estimated_delivery_date,
              t.envelope_id, e.name AS envelope_name, e.color AS envelope_color,
              t.assignment_source
       FROM mercury_transactions t
       JOIN mercury_accounts a ON a.id = t.account_id
       LEFT JOIN envelopes e ON e.id = t.envelope_id
       ${whereSql}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT ?`,
    )
    .bind(...binds)
    .all();

  return res.results;
}

export async function listSchedules(db: D1Database, today: string = todayIsoDate()) {
  const dash = await getDashboardData(db, today);
  return [...dash.envelopes, ...dash.protected_goals]
    .filter((e) => e.schedule !== null)
    .map((e) => ({
      ...e.schedule!,
      envelope_name: e.name,
      envelope_balance_cents: e.balance_cents,
      account_role: e.account_role,
    }));
}

export async function assignTransactionEnvelope(
  db: D1Database,
  txnId: string,
  input: {
    envelope_id: string | null;
    remember_rule?: boolean;
    apply_to_existing?: boolean;
  },
): Promise<{
  rule_created: { id: string; match_type: RuleMatchType; match_value: string } | null;
  retroactively_matched: number;
}> {
  const revision = await readRevision(db);
  const txn = await db
    .prepare(
      `SELECT t.*, a.role AS account_role
       FROM mercury_transactions t
       JOIN mercury_accounts a ON a.id = t.account_id
       WHERE t.id = ?`,
    )
    .bind(txnId)
    .first<MercuryTransactionRow & { account_role: string }>();
  if (!txn) {
    throw new InputError("Transaction not found.");
  }

  if (input.envelope_id) {
    if (txn.status === "cancelled" || txn.status === "failed") {
      throw new InputError("Cancelled or failed transactions cannot be assigned to an envelope.");
    }
    if (txn.status === "pending" && txn.amount_cents > 0) {
      throw new InputError("Pending deposits cannot be assigned until settled.");
    }
    const env = await db
      .prepare("SELECT id, account_role FROM envelopes WHERE id = ? AND archived_at IS NULL")
      .bind(input.envelope_id)
      .first<{ id: string; account_role: string }>();
    if (!env) throw new InputError("Envelope not found.");
    // Invariant 4: Savings transactions stay isolated from Checking envelopes.
    if (input.remember_rule && env.account_role !== "primary_checking") {
      throw new InputError("Merchant rules require a Checking envelope.");
    }
    if (txn.account_role !== env.account_role) {
      throw new InputError(
        "Transactions can only be assigned to envelopes on the same account pool.",
      );
    }
  }

  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE mercury_transactions
         SET envelope_id = ?,
             assignment_source = ?,
             matched_rule_id = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(input.envelope_id, "manual", nowIso, txnId),
  ];

  let priorRule: MerchantRuleRow | null = null;
  let ruleCreated: { id: string; match_type: RuleMatchType; match_value: string } | null = null;

  if (input.envelope_id && input.remember_rule) {
    const inferred = inferRuleForTransaction(txn);
    if (inferred) {
      priorRule = await existingRule(db, inferred.match_type, inferred.match_value);
      const ruleId = priorRule?.id ?? crypto.randomUUID();
      stmts.push(
        db
          .prepare(
            `INSERT INTO merchant_rules (
              id, envelope_id, match_type, match_value, priority, active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 100, 1, ?, ?)
            ON CONFLICT(match_type, match_value) DO UPDATE SET
              envelope_id = excluded.envelope_id,
              active = 1,
              updated_at = excluded.updated_at`,
          )
          .bind(
            ruleId,
            input.envelope_id,
            inferred.match_type,
            inferred.match_value,
            nowIso,
            nowIso,
          ),
      );
      ruleCreated = {
        id: ruleId,
        match_type: inferred.match_type,
        match_value: inferred.match_value,
      };
    }
  }

  let retroactivelyMatched = 0;
  if (input.envelope_id && input.remember_rule && input.apply_to_existing && ruleCreated) {
    const [rulesRes, unassignedRes] = await Promise.all([
      db
        .prepare("SELECT * FROM merchant_rules WHERE active = 1 AND id != ?")
        .bind(ruleCreated.id)
        .all<MerchantRuleRow>(),
      db
        .prepare(
          `SELECT t.id,t.status,t.amount_cents,t.counterparty_id,t.counterparty_name,t.merchant_name,t.bank_description FROM mercury_transactions t
           JOIN mercury_accounts a ON a.id = t.account_id
           WHERE t.assignment_source IS NULL AND t.envelope_id IS NULL AND t.id != ? AND a.role = 'primary_checking'`,
        )
        .bind(txnId)
        .all<MercuryTransactionRow>(),
    ]);

    const newRule = {
      ...ruleCreated,
      priority: priorRule?.priority ?? 100,
      envelope_id: input.envelope_id,
      active: 1,
      created_at: priorRule?.created_at ?? nowIso,
      updated_at: nowIso,
    };
    const rules = [...rulesRes.results, newRule];
    for (const candidate of unassignedRes.results) {
      if (!transactionCountsTowardBalance(candidate)) continue;
      const match = matchTransactionToRule(candidate, rules);
      if (match && match.id === ruleCreated.id) {
        retroactivelyMatched += 1;
        stmts.push(
          db
            .prepare(
              `UPDATE mercury_transactions
               SET envelope_id = ?, assignment_source = 'rule', matched_rule_id = ?, updated_at = ?
               WHERE id = ? AND assignment_source IS NULL AND envelope_id IS NULL`,
            )
            .bind(match.envelope_id, match.id, nowIso, candidate.id),
        );
      }
    }
  }

  await commit(db, revision, stmts);
  return { rule_created: ruleCreated, retroactively_matched: retroactivelyMatched };
}

export async function listMerchantRules(db: D1Database) {
  const res = await db
    .prepare(
      `SELECT r.*, e.name AS envelope_name, e.color AS envelope_color
       FROM merchant_rules r
       JOIN envelopes e ON e.id = r.envelope_id
       WHERE r.active = 1 AND e.archived_at IS NULL
       ORDER BY r.priority ASC, r.created_at DESC`,
    )
    .all<MerchantRuleRow & { envelope_name: string; envelope_color: string }>();
  return res.results;
}

async function existingRule(db: D1Database, type: RuleMatchType, value: string) {
  return db
    .prepare("SELECT * FROM merchant_rules WHERE match_type=? AND match_value=?")
    .bind(type, value)
    .first<MerchantRuleRow>();
}

export async function createMerchantRule(
  db: D1Database,
  input: {
    envelope_id: string;
    match_type: RuleMatchType;
    match_value: string;
    priority?: number;
  },
): Promise<{ id: string }> {
  const revision = await readRevision(db);
  const env = await db
    .prepare(
      "SELECT id FROM envelopes WHERE id = ? AND archived_at IS NULL AND account_role='primary_checking'",
    )
    .bind(input.envelope_id)
    .first<{ id: string }>();
  if (!env) throw new InputError("Envelope not found.");

  const value =
    input.match_type === "counterparty_id"
      ? input.match_value.trim()
      : normalizeMerchantText(input.match_value);
  if (!value) throw new InputError("Match value is required.");

  const id = (await existingRule(db, input.match_type, value))?.id ?? crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await commit(db, revision, [
    db
      .prepare(
        `INSERT INTO merchant_rules (
        id, envelope_id, match_type, match_value, priority, active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(match_type, match_value) DO UPDATE SET
        envelope_id = excluded.envelope_id,
        priority = excluded.priority,
        active = 1,
        updated_at = excluded.updated_at`,
      )
      .bind(id, input.envelope_id, input.match_type, value, input.priority ?? 100, nowIso, nowIso),
  ]);

  return { id };
}

export async function deleteMerchantRule(db: D1Database, ruleId: string): Promise<void> {
  await commit(db, await readRevision(db), [
    db
      .prepare("UPDATE merchant_rules SET active=0, updated_at=? WHERE id=?")
      .bind(new Date().toISOString(), ruleId),
  ]);
}

export async function upsertDripSchedule(
  db: D1Database,
  input: {
    envelope_id: string;
    cadence: DripCadence;
    mode: DripMode;
    amount_cents?: number | null;
    target_cents?: number | null;
    target_date?: string | null;
    anchor_date?: string;
    active?: boolean;
    stop_at_target?: boolean;
  },
): Promise<{ id: string }> {
  const revision = await readRevision(db);
  const env = await db
    .prepare("SELECT * FROM envelopes WHERE id = ? AND archived_at IS NULL")
    .bind(input.envelope_id)
    .first<EnvelopeRow>();
  if (!env) throw new InputError("Envelope not found.");

  if (input.mode === "fixed_amount") {
    if (
      !input.amount_cents ||
      !Number.isSafeInteger(input.amount_cents) ||
      input.amount_cents <= 0
    ) {
      throw new InputError("Fixed amount schedule requires a positive amount_cents.");
    }
  } else {
    if (
      !input.target_cents ||
      !Number.isSafeInteger(input.target_cents) ||
      input.target_cents <= 0
    ) {
      throw new InputError("Target date schedule requires a positive target_cents.");
    }
    if (!validBudgetDate(input.target_date)) {
      throw new InputError("Target date schedule requires a YYYY-MM-DD target_date.");
    }
  }

  const today = todayIsoDate();
  const anchor = input.anchor_date ?? today;
  if (!validBudgetDate(anchor)) throw new InputError("Invalid schedule anchor date.");
  const nowIso = new Date().toISOString();

  const existing = await db
    .prepare("SELECT * FROM drip_schedules WHERE envelope_id = ? AND archived_at IS NULL")
    .bind(input.envelope_id)
    .first<DripScheduleRow>();

  const id = existing?.id ?? crypto.randomUUID();
  const activeInt = input.active === false ? 0 : 1;
  const stopInt = input.stop_at_target === false ? 0 : 1;

  const stmts: D1PreparedStatement[] = [];
  const baseline =
    existing?.cadence === input.cadence && existing.anchor_date === anchor
      ? existing.next_run_date
      : anchor;
  // The anchor sets cadence, not a debt for dates before creation or edit.
  const next = firstRunOnOrAfter(baseline, input.cadence, anchor, today);
  if (existing) {
    stmts.push(
      db
        .prepare(
          `UPDATE drip_schedules
           SET cadence = ?, mode = ?, amount_cents = ?, target_cents = ?, target_date = ?,
               anchor_date = ?, next_run_date = ?, active = ?, stop_at_target = ?,
               last_skipped_reason = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          input.cadence,
          input.mode,
          input.amount_cents ?? null,
          input.target_cents ?? null,
          input.target_date ?? null,
          anchor,
          next,
          activeInt,
          stopInt,
          nowIso,
          id,
        ),
    );
  } else {
    stmts.push(
      db
        .prepare(
          `INSERT INTO drip_schedules (
            id, envelope_id, cadence, mode, amount_cents, target_cents, target_date,
            anchor_date, next_run_date, active, stop_at_target, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          input.envelope_id,
          input.cadence,
          input.mode,
          input.amount_cents ?? null,
          input.target_cents ?? null,
          input.target_date ?? null,
          anchor,
          next,
          activeInt,
          stopInt,
          nowIso,
          nowIso,
        ),
    );
  }

  // Keep envelope target_cents / target_date in sync with target_date schedule
  if (input.target_cents || input.target_date) {
    stmts.push(
      db
        .prepare(
          `UPDATE envelopes
           SET target_cents = COALESCE(?, target_cents),
               target_date = COALESCE(?, target_date),
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(input.target_cents ?? null, input.target_date ?? null, nowIso, input.envelope_id),
    );
  }

  await commit(db, revision, stmts);
  return { id };
}

export async function deleteDripSchedule(db: D1Database, scheduleId: string): Promise<void> {
  const at = new Date().toISOString();
  await commit(db, await readRevision(db), [
    db
      .prepare("UPDATE drip_schedules SET active=0, archived_at=?, updated_at=? WHERE id=?")
      .bind(at, at, scheduleId),
  ]);
}

export interface DripRunSummary {
  runDate: string;
  entriesCreated: number;
  totalDrippedCents: number;
  skippedCount: number;
}

/**
 * Evaluates all active drip schedules due on or before `asOfDate` (YYYY-MM-DD).
 * Idempotent by UNIQUE(schedule_id, run_key). Never drives Safe-to-Spend negative:
 * if Safe-to-Spend is insufficient, records last_skipped_reason on the schedule.
 */
export async function runDueDripsInDb(
  db: D1Database,
  asOfDate: string = todayIsoDate(),
): Promise<DripRunSummary> {
  const revision = await readRevision(db);
  const dash = await getDashboardData(db, asOfDate);
  if (!dash.sync.fresh) throw new InputError("Sync Mercury before running scheduled funding.");
  const writes: D1PreparedStatement[] = [];
  let remainingSafeToSpend = dash.safe_to_spend.safe_to_spend_cents;
  const balanceByEnvelope = new Map<string, number>();
  const roleByEnvelope = new Map<string, AccountRole>();
  for (const env of [...dash.envelopes, ...dash.protected_goals]) {
    balanceByEnvelope.set(env.id, env.balance_cents);
    roleByEnvelope.set(env.id, env.account_role);
  }
  let protectedTotal = dash.safe_to_spend.protected_goals_total_cents;
  const savingsAvailable = dash.safe_to_spend.savings_available_cents;

  const dueRes = await db
    .prepare(
      `SELECT s.* FROM drip_schedules s
       JOIN envelopes e ON e.id = s.envelope_id
       WHERE s.active = 1 AND s.archived_at IS NULL AND e.archived_at IS NULL AND s.next_run_date <= ?
       ORDER BY s.next_run_date ASC, s.created_at ASC`,
    )
    .bind(asOfDate)
    .all<DripScheduleRow>();

  const nowIso = new Date().toISOString();
  let entriesCreated = 0;
  let totalDrippedCents = 0;
  let skippedCount = 0;

  for (const sched of dueRes.results) {
    let runDate = sched.next_run_date;
    let currentBal = balanceByEnvelope.get(sched.envelope_id) ?? 0;
    let skippedReason: string | null = null;
    const prior = await db
      .prepare("SELECT run_key FROM ledger_entries WHERE schedule_id=? AND run_key BETWEEN ? AND ?")
      .bind(sched.id, runDate, asOfDate)
      .all<{ run_key: string }>();
    const funded = new Set(prior.results.map((r) => r.run_key));
    let guard = 0;

    while (runDate <= asOfDate && guard < 366) {
      guard += 1;
      const { amountCents } = computeDripAmountCents(sched, currentBal, runDate);
      const nextDate = nextRunDateIso(runDate, sched.cadence, sched.anchor_date);

      if (amountCents <= 0 || funded.has(runDate)) {
        runDate = nextDate;
        continue;
      }

      const isProtected = roleByEnvelope.get(sched.envelope_id) === "protected_savings";
      const positiveDelta = Math.max(0, currentBal + amountCents) - Math.max(0, currentBal);
      let requiredSafeToSpend = positiveDelta;
      if (isProtected) {
        const prevSweep = Math.max(0, protectedTotal - savingsAvailable);
        const nextSweep = Math.max(0, protectedTotal + positiveDelta - savingsAvailable);
        requiredSafeToSpend = nextSweep - prevSweep;
      }

      if (remainingSafeToSpend < requiredSafeToSpend) {
        skippedReason = `Paused on ${runDate}: Safe-to-Spend is below scheduled drip`;
        skippedCount += 1;
        break;
      }
      writes.push(
        db
          .prepare(
            `INSERT INTO ledger_entries (
                id, transfer_group_id, envelope_id, entry_type, delta_cents,
                note, schedule_id, run_key, created_at
              ) VALUES (?, ?, ?, 'scheduled_drip', ?, ?, ?, ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            crypto.randomUUID(),
            sched.envelope_id,
            amountCents,
            `Auto drip (${sched.cadence}) for ${runDate}`,
            sched.id,
            runDate,
            nowIso,
          ),
      );
      currentBal += amountCents;
      if (isProtected) protectedTotal += positiveDelta;
      remainingSafeToSpend -= requiredSafeToSpend;
      entriesCreated++;
      totalDrippedCents += amountCents;
      runDate = nextDate;
    }
    writes.push(
      db
        .prepare(
          "UPDATE drip_schedules SET next_run_date=?,last_skipped_reason=?,updated_at=? WHERE id=?",
        )
        .bind(runDate, skippedReason, nowIso, sched.id),
    );
  }

  writes.push(
    db
      .prepare(
        `INSERT INTO sync_state (key, value, updated_at) VALUES ('last_drip_run_date', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(asOfDate, nowIso),
  );
  await commit(db, revision, writes);

  return {
    runDate: asOfDate,
    entriesCreated,
    totalDrippedCents,
    skippedCount,
  };
}
