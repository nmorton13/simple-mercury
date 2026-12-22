import {
  computeDripAmountCents,
  nextRunDateIso,
  summarizeSchedule,
  todayIsoDate,
} from "./drips.ts";
import {
  buildTransferEntries,
  computeEnvelopeBalance,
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
  const [accountsRes, envelopesRes, ledgerRes, schedulesRes, txnsRes, syncRes] = await Promise.all([
    db.prepare("SELECT * FROM mercury_accounts ORDER BY kind ASC, name ASC").all<MercuryAccountRow>(),
    db
      .prepare(
        "SELECT * FROM envelopes WHERE archived_at IS NULL ORDER BY sort_order ASC, created_at ASC",
      )
      .all<EnvelopeRow>(),
    db
      .prepare("SELECT envelope_id, SUM(delta_cents) AS total FROM ledger_entries GROUP BY envelope_id")
      .all<{ envelope_id: string; total: number }>(),
    db.prepare("SELECT * FROM drip_schedules").all<DripScheduleRow>(),
    db
      .prepare("SELECT * FROM mercury_transactions ORDER BY created_at DESC LIMIT 200")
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

  // Query ALL transactions assigned to envelopes (not only the recent 200) so balances are exact
  const assignedTxnsRes = await db
    .prepare(
      "SELECT envelope_id, status, amount_cents FROM mercury_transactions WHERE envelope_id IS NOT NULL",
    )
    .all<{ envelope_id: string; status: string; amount_cents: number }>();

  const txnsByEnvelope = new Map<string, Array<{ status: string; amount_cents: number }>>();
  for (const t of assignedTxnsRes.results) {
    const list = txnsByEnvelope.get(t.envelope_id) ?? [];
    list.push({ status: t.status, amount_cents: t.amount_cents });
    txnsByEnvelope.set(t.envelope_id, list);
  }

  const checkingEnvelopes: EnvelopeSummary[] = [];
  const protectedGoals: EnvelopeSummary[] = [];
  for (const env of envelopesRes.results) {
    if (env.account_role !== "primary_checking" && env.account_role !== "protected_savings") {
      continue;
    }
    const bal = computeEnvelopeBalance({
      id: env.id,
      ledgerDeltaCents: ledgerMap.get(env.id) ?? 0,
      assignedTransactions: txnsByEnvelope.get(env.id) ?? [],
    });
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
      last_full_sync_at: syncMeta.last_full_sync_at ?? null,
      last_drip_run_date: syncMeta.last_drip_run_date ?? null,
      last_sync_error: syncMeta.last_sync_error ?? null,
    },
  };
}

export async function createEnvelope(
  db: D1Database,
  input: {
    name: string;
    account_role?: AccountRole;
    kind?: EnvelopeKind;
    color?: string;
    target_cents?: number | null;
    target_date?: string | null;
    initial_amount_cents?: number;
  },
): Promise<{ id: string }> {
  const name = input.name.trim();
  if (!name) throw new Error("Envelope name is required.");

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
    typeof input.target_cents === "number" && Number.isInteger(input.target_cents) && input.target_cents > 0
      ? input.target_cents
      : null;

  const maxSort = await db
    .prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM envelopes")
    .first<{ m: number }>();

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO envelopes (
          id, account_role, kind, name, color, target_cents, target_date, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        accountRole,
        kind,
        name,
        color,
        targetCents,
        input.target_date?.trim() || null,
        (maxSort?.m ?? -1) + 1,
        nowIso,
        nowIso,
      ),
  ];

  if (
    typeof input.initial_amount_cents === "number" &&
    Number.isInteger(input.initial_amount_cents) &&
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

  await db.batch(stmts);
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
  },
): Promise<boolean> {
  const existing = await db
    .prepare("SELECT * FROM envelopes WHERE id = ? AND archived_at IS NULL")
    .bind(id)
    .first<EnvelopeRow>();
  if (!existing) return false;

  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `UPDATE envelopes
       SET name = ?, kind = ?, color = ?, target_cents = ?, target_date = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      input.name?.trim() || existing.name,
      input.kind === "goal" || input.kind === "expense" ? input.kind : existing.kind,
      input.color?.trim() || existing.color,
      input.target_cents !== undefined ? input.target_cents : existing.target_cents,
      input.target_date !== undefined ? input.target_date : existing.target_date,
      nowIso,
      id,
    )
    .run();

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
  const existing = await db
    .prepare("SELECT * FROM envelopes WHERE id = ? AND archived_at IS NULL")
    .bind(id)
    .first<EnvelopeRow>();
  if (!existing) return false;

  const [ledgerRow, txnsRes] = await Promise.all([
    db
      .prepare("SELECT COALESCE(SUM(delta_cents), 0) AS total FROM ledger_entries WHERE envelope_id = ?")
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

  await db.batch(stmts);
  return true;
}

async function resolveOrCreateDefaultProtectedGoal(db: D1Database): Promise<string> {
  const existing = await db
    .prepare(
      `SELECT id FROM envelopes
       WHERE account_role = 'protected_savings' AND archived_at IS NULL
       ORDER BY sort_order ASC, created_at ASC LIMIT 1`,
    )
    .first<{ id: string }>();
  if (existing) return existing.id;

  const created = await createEnvelope(db, {
    name: "Protected Savings",
    account_role: "protected_savings",
    kind: "goal",
    color: "#1d4ed8",
  });
  return created.id;
}

export async function executeVirtualTransfer(
  db: D1Database,
  input: { from_id: string; to_id: string; amount_cents: number; note?: string },
): Promise<{ transfer_group_id: string }> {
  let fromId = input.from_id;
  let toId = input.to_id;

  if (fromId === PROTECTED_GOALS_DEFAULT_ID) {
    fromId = await resolveOrCreateDefaultProtectedGoal(db);
  }
  if (toId === PROTECTED_GOALS_DEFAULT_ID) {
    toId = await resolveOrCreateDefaultProtectedGoal(db);
  }

  const built = buildTransferEntries({
    fromId,
    toId,
    amountCents: input.amount_cents,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }

  // Verify every referenced envelope exists and is active
  for (const entry of built.entries) {
    const exists = await db
      .prepare("SELECT id FROM envelopes WHERE id = ? AND archived_at IS NULL")
      .bind(entry.envelope_id)
      .first<{ id: string }>();
    if (!exists) {
      throw new Error(`Envelope not found: ${entry.envelope_id}`);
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

  await db.batch(stmts);
  return { transfer_group_id: groupId };
}

export async function listTransactions(
  db: D1Database,
  options: {
    envelopeId?: string | null;
    accountRole?: string | null;
    search?: string | null;
    limit?: number;
  } = {},
) {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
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

  if (options.search?.trim()) {
    const pattern = `%${options.search.trim().toLowerCase()}%`;
    where.push(
      "(LOWER(COALESCE(t.merchant_name, '')) LIKE ? OR LOWER(COALESCE(t.counterparty_name, '')) LIKE ? OR LOWER(COALESCE(t.bank_description, '')) LIKE ? OR LOWER(COALESCE(t.note, '')) LIKE ?)",
    );
    binds.push(pattern, pattern, pattern, pattern);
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
       ORDER BY t.created_at DESC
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
    throw new Error("Transaction not found.");
  }

  if (input.envelope_id) {
    if (txn.status === "cancelled" || txn.status === "failed") {
      throw new Error("Cancelled or failed transactions cannot be assigned to an envelope.");
    }
    if (txn.status === "pending" && txn.amount_cents > 0) {
      throw new Error("Pending deposits cannot be assigned until settled.");
    }
    const env = await db
      .prepare("SELECT id, account_role FROM envelopes WHERE id = ? AND archived_at IS NULL")
      .bind(input.envelope_id)
      .first<{ id: string; account_role: string }>();
    if (!env) throw new Error("Envelope not found.");
    // Invariant 4: Savings transactions stay isolated from Checking envelopes.
    if (txn.account_role !== env.account_role) {
      throw new Error("Transactions can only be assigned to envelopes on the same account pool.");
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
      .bind(
        input.envelope_id,
        input.envelope_id ? "manual" : null,
        nowIso,
        txnId,
      ),
  ];

  let ruleCreated: { id: string; match_type: RuleMatchType; match_value: string } | null = null;

  if (input.envelope_id && input.remember_rule) {
    const inferred = inferRuleForTransaction(txn);
    if (inferred) {
      const ruleId = crypto.randomUUID();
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
          .bind(ruleId, input.envelope_id, inferred.match_type, inferred.match_value, nowIso, nowIso),
      );
      ruleCreated = {
        id: ruleId,
        match_type: inferred.match_type,
        match_value: inferred.match_value,
      };
    }
  }

  await db.batch(stmts);

  let retroactivelyMatched = 0;
  if (input.envelope_id && input.remember_rule && input.apply_to_existing && ruleCreated) {
    const [rulesRes, unassignedRes] = await Promise.all([
      db.prepare("SELECT * FROM merchant_rules WHERE active = 1").all<MerchantRuleRow>(),
      db
        .prepare(
          `SELECT t.* FROM mercury_transactions t
           JOIN mercury_accounts a ON a.id = t.account_id
           WHERE t.envelope_id IS NULL AND t.id != ? AND a.role = 'primary_checking'`,
        )
        .bind(txnId)
        .all<MercuryTransactionRow>(),
    ]);

    const retroStmts: D1PreparedStatement[] = [];
    for (const candidate of unassignedRes.results) {
      const match = matchTransactionToRule(candidate, rulesRes.results);
      if (match && match.envelope_id === input.envelope_id) {
        retroactivelyMatched += 1;
        retroStmts.push(
          db
            .prepare(
              `UPDATE mercury_transactions
               SET envelope_id = ?, assignment_source = 'rule', matched_rule_id = ?, updated_at = ?
               WHERE id = ? AND envelope_id IS NULL`,
            )
            .bind(match.envelope_id, match.id, nowIso, candidate.id),
        );
      }
    }
    if (retroStmts.length > 0) {
      await db.batch(retroStmts);
    }
  }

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

export async function createMerchantRule(
  db: D1Database,
  input: {
    envelope_id: string;
    match_type: RuleMatchType;
    match_value: string;
    priority?: number;
  },
): Promise<{ id: string }> {
  const env = await db
    .prepare("SELECT id FROM envelopes WHERE id = ? AND archived_at IS NULL")
    .bind(input.envelope_id)
    .first<{ id: string }>();
  if (!env) throw new Error("Envelope not found.");

  const value =
    input.match_type === "counterparty_id"
      ? input.match_value.trim()
      : normalizeMerchantText(input.match_value);
  if (!value) throw new Error("Match value is required.");

  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await db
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
    .bind(id, input.envelope_id, input.match_type, value, input.priority ?? 100, nowIso, nowIso)
    .run();

  return { id };
}

export async function deleteMerchantRule(db: D1Database, ruleId: string): Promise<void> {
  await db.prepare("DELETE FROM merchant_rules WHERE id = ?").bind(ruleId).run();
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
  const env = await db
    .prepare("SELECT * FROM envelopes WHERE id = ? AND archived_at IS NULL")
    .bind(input.envelope_id)
    .first<EnvelopeRow>();
  if (!env) throw new Error("Envelope not found.");

  if (input.mode === "fixed_amount") {
    if (!input.amount_cents || !Number.isInteger(input.amount_cents) || input.amount_cents <= 0) {
      throw new Error("Fixed amount schedule requires a positive amount_cents.");
    }
  } else {
    if (!input.target_cents || !Number.isInteger(input.target_cents) || input.target_cents <= 0) {
      throw new Error("Target date schedule requires a positive target_cents.");
    }
    if (!input.target_date || !/^\d{4}-\d{2}-\d{2}$/.test(input.target_date)) {
      throw new Error("Target date schedule requires a YYYY-MM-DD target_date.");
    }
  }

  const today = todayIsoDate();
  const anchor = input.anchor_date && /^\d{4}-\d{2}-\d{2}$/.test(input.anchor_date)
    ? input.anchor_date
    : today;
  const nowIso = new Date().toISOString();

  const existing = await db
    .prepare("SELECT id FROM drip_schedules WHERE envelope_id = ?")
    .bind(input.envelope_id)
    .first<{ id: string }>();

  const id = existing?.id ?? crypto.randomUUID();
  const activeInt = input.active === false ? 0 : 1;
  const stopInt = input.stop_at_target === false ? 0 : 1;

  const stmts: D1PreparedStatement[] = [];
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
          anchor,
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
          anchor,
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

  await db.batch(stmts);
  return { id };
}

export async function deleteDripSchedule(db: D1Database, scheduleId: string): Promise<void> {
  await db.prepare("DELETE FROM drip_schedules WHERE id = ?").bind(scheduleId).run();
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
  const dash = await getDashboardData(db, asOfDate);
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
       WHERE s.active = 1 AND e.archived_at IS NULL AND s.next_run_date <= ?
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
    let guard = 0;

    while (runDate <= asOfDate && guard < 366) {
      guard += 1;
      const { amountCents } = computeDripAmountCents(sched, currentBal, runDate);
      const nextDate = nextRunDateIso(runDate, sched.cadence, sched.anchor_date);

      if (amountCents <= 0) {
        // Target already reached; advance schedule date cleanly
        await db
          .prepare(
            "UPDATE drip_schedules SET next_run_date = ?, last_skipped_reason = NULL, updated_at = ? WHERE id = ?",
          )
          .bind(nextDate, nowIso, sched.id)
          .run();
        runDate = nextDate;
        continue;
      }

      const isProtected = roleByEnvelope.get(sched.envelope_id) === "protected_savings";
      let requiredSafeToSpend = amountCents;
      if (isProtected) {
        const prevSweep = Math.max(0, protectedTotal - savingsAvailable);
        const nextSweep = Math.max(0, protectedTotal + amountCents - savingsAvailable);
        requiredSafeToSpend = nextSweep - prevSweep;
      }

      if (remainingSafeToSpend < requiredSafeToSpend) {
        skippedReason = `Paused on ${runDate}: Safe-to-Spend is below scheduled drip`;
        skippedCount += 1;
        await db
          .prepare(
            "UPDATE drip_schedules SET last_skipped_reason = ?, updated_at = ? WHERE id = ?",
          )
          .bind(skippedReason, nowIso, sched.id)
          .run();
        break;
      }

      const existingEntry = await db
        .prepare("SELECT id FROM ledger_entries WHERE schedule_id = ? AND run_key = ?")
        .bind(sched.id, runDate)
        .first<{ id: string }>();

      const batch: D1PreparedStatement[] = [];
      if (!existingEntry) {
        batch.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO ledger_entries (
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
      }

      batch.push(
        db
          .prepare(
            "UPDATE drip_schedules SET next_run_date = ?, last_skipped_reason = NULL, updated_at = ? WHERE id = ?",
          )
          .bind(nextDate, nowIso, sched.id),
      );

      await db.batch(batch);

      if (!existingEntry) {
        const beforePositive = Math.max(0, currentBal);
        currentBal += amountCents;
        const afterPositive = Math.max(0, currentBal);
        const positiveDelta = afterPositive - beforePositive;
        if (isProtected) {
          const prevSweep = Math.max(0, protectedTotal - savingsAvailable);
          protectedTotal += positiveDelta;
          const nextSweep = Math.max(0, protectedTotal - savingsAvailable);
          remainingSafeToSpend -= nextSweep - prevSweep;
        } else {
          remainingSafeToSpend -= positiveDelta;
        }
        balanceByEnvelope.set(sched.envelope_id, currentBal);
        entriesCreated += 1;
        totalDrippedCents += amountCents;
      }

      runDate = nextDate;
    }
  }

  await db
    .prepare(
      `INSERT INTO sync_state (key, value, updated_at) VALUES ('last_drip_run_date', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(asOfDate, nowIso)
    .run();

  return {
    runDate: asOfDate,
    entriesCreated,
    totalDrippedCents,
    skippedCount,
  };
}
