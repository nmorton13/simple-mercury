export function dollarsToCents(amount: number): number {
  if (!Number.isFinite(amount)) {
    throw new Error(`Invalid dollar amount: ${String(amount)}`);
  }
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents)) throw new Error("Unsafe monetary value");
  return cents;
}

/**
 * Determines whether a Mercury transaction is included in an envelope's derived balance.
 * - Settled transactions ('sent') always count (debits negative, refunds/credits positive).
 * - Pending debits (amount_cents < 0) count immediately, matching Mercury's availableBalance.
 * - Pending incoming deposits (amount_cents > 0) do NOT count until settled.
 * - Failed / cancelled transactions never count.
 */
export function transactionCountsTowardBalance(txn: {
  status: string;
  amount_cents: number;
}): boolean {
  if (txn.status === "sent") return true;
  if (txn.status === "pending" && txn.amount_cents < 0) return true;
  return false;
}

export interface EnvelopeBalanceInput {
  id: string;
  ledgerDeltaCents: number;
  assignedTransactions: ReadonlyArray<{ status: string; amount_cents: number }>;
}

export interface EnvelopeBalanceResult {
  id: string;
  allocated_cents: number;
  spent_cents: number;
  balance_cents: number;
}

export function computeEnvelopeBalance(input: EnvelopeBalanceInput): EnvelopeBalanceResult {
  let txNetCents = 0;
  for (const txn of input.assignedTransactions) {
    if (transactionCountsTowardBalance(txn)) {
      txNetCents += txn.amount_cents;
    }
  }
  return {
    id: input.id,
    allocated_cents: input.ledgerDeltaCents,
    spent_cents: txNetCents,
    balance_cents: input.ledgerDeltaCents + txNetCents,
  };
}

export interface SafeToSpendSummary {
  checking_available_cents: number;
  checking_current_cents: number;
  reserved_in_envelopes_cents: number;
  overspent_envelopes_cents: number;
  protected_goals_total_cents: number;
  savings_available_cents: number;
  pending_sweep_to_savings_cents: number;
  excess_in_savings_cents: number;
  safe_to_spend_cents: number;
  pending_incoming_cents: number;
}

/**
 * Exact Safe-to-Spend & Protected Goals invariant:
 *   reserved_in_envelopes_cents    = SUM(MAX(0, checking_envelope.balance_cents))
 *   protected_goals_total_cents    = SUM(MAX(0, protected_goal.balance_cents))
 *   pending_sweep_to_savings_cents = MAX(0, protected_goals_total_cents - savings_available_cents)
 *   excess_in_savings_cents        = MAX(0, savings_available_cents - protected_goals_total_cents)
 *   safe_to_spend_cents            = checking_available_cents
 *                                    - reserved_in_envelopes_cents
 *                                    - pending_sweep_to_savings_cents
 *
 * Moving money virtually into Protected Goals reserves it out of Safe-to-Spend immediately
 * and increments pending_sweep_to_savings_cents. Once the real transfer from Checking to
 * Savings completes in Mercury, Checking drops by the same amount that pending_sweep drops,
 * keeping Safe-to-Spend completely unchanged with zero drift.
 */
export function computeSafeToSpend(params: {
  checkingAvailableCents: number;
  checkingCurrentCents: number;
  envelopeBalancesCents: ReadonlyArray<number>;
  checkingTransactions: ReadonlyArray<{ status: string; amount_cents: number }>;
  protectedGoalBalancesCents?: ReadonlyArray<number>;
  savingsAvailableCents?: number;
}): SafeToSpendSummary {
  let reserved = 0;
  let overspent = 0;
  for (const bal of params.envelopeBalancesCents) {
    if (bal > 0) {
      reserved += bal;
    } else if (bal < 0) {
      overspent += -bal;
    }
  }

  let protectedTotal = 0;
  for (const bal of params.protectedGoalBalancesCents ?? []) {
    if (bal > 0) {
      protectedTotal += bal;
    }
  }

  const savingsAvailable = params.savingsAvailableCents ?? 0;
  const pendingSweepToSavings = Math.max(0, protectedTotal - savingsAvailable);
  const excessInSavings = Math.max(0, savingsAvailable - protectedTotal);

  let pendingIncoming = 0;
  for (const txn of params.checkingTransactions) {
    if (txn.status === "pending" && txn.amount_cents > 0) {
      pendingIncoming += txn.amount_cents;
    }
  }

  return {
    checking_available_cents: params.checkingAvailableCents,
    checking_current_cents: params.checkingCurrentCents,
    reserved_in_envelopes_cents: reserved,
    overspent_envelopes_cents: overspent,
    protected_goals_total_cents: protectedTotal,
    savings_available_cents: savingsAvailable,
    pending_sweep_to_savings_cents: pendingSweepToSavings,
    excess_in_savings_cents: excessInSavings,
    safe_to_spend_cents: params.checkingAvailableCents - reserved - pendingSweepToSavings,
    pending_incoming_cents: pendingIncoming,
  };
}

export const SAFE_TO_SPEND_ID = "safe_to_spend";
export const PROTECTED_GOALS_DEFAULT_ID = "protected_goals_default";

export interface TransferValidationResult {
  ok: true;
  entries: Array<{ envelope_id: string; delta_cents: number }>;
}

export interface TransferValidationError {
  ok: false;
  error: string;
}

export function buildTransferEntries(params: {
  fromId: string;
  toId: string;
  amountCents: number;
}): TransferValidationResult | TransferValidationError {
  const { fromId, toId, amountCents } = params;
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { ok: false, error: "Transfer amount must be a positive integer in cents." };
  }
  if (!fromId || !toId) {
    return { ok: false, error: "Both source and destination are required." };
  }
  if (fromId === toId) {
    return { ok: false, error: "Source and destination must be different." };
  }

  const entries: Array<{ envelope_id: string; delta_cents: number }> = [];
  if (fromId !== SAFE_TO_SPEND_ID) {
    entries.push({ envelope_id: fromId, delta_cents: -amountCents });
  }
  if (toId !== SAFE_TO_SPEND_ID) {
    entries.push({ envelope_id: toId, delta_cents: amountCents });
  }
  if (entries.length === 0) {
    return { ok: false, error: "Transfer must involve at least one envelope." };
  }
  return { ok: true, entries };
}
