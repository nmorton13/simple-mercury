export type AccountRole = "primary_checking" | "protected_savings" | "ignored";
export type EnvelopeKind = "expense" | "goal";
export type LedgerEntryType = "manual_transfer" | "scheduled_drip" | "archive_release";
export type DripCadence = "daily" | "weekly" | "biweekly" | "semimonthly" | "monthly";
export type DripMode = "fixed_amount" | "target_date";
export type RuleMatchType = "counterparty_id" | "counterparty_name" | "description_contains";
export type AssignmentSource = "manual" | "rule";

export interface MercuryAccountRow {
  id: string;
  name: string;
  kind: string;
  status: string;
  role: AccountRole;
  current_balance_cents: number;
  available_balance_cents: number;
  last_synced_at: string;
}

export interface EnvelopeRow {
  id: string;
  account_role: AccountRole;
  kind: EnvelopeKind;
  name: string;
  color: string;
  icon: string | null;
  target_cents: number | null;
  target_date: string | null;
  due_day: number | null;
  sort_order: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DripScheduleRow {
  id: string;
  envelope_id: string;
  cadence: DripCadence;
  mode: DripMode;
  amount_cents: number | null;
  target_cents: number | null;
  target_date: string | null;
  anchor_date: string;
  next_run_date: string;
  active: number;
  stop_at_target: number;
  last_skipped_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface MerchantRuleRow {
  id: string;
  envelope_id: string;
  match_type: RuleMatchType;
  match_value: string;
  priority: number;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface MercuryTransactionRow {
  id: string;
  account_id: string;
  amount_cents: number;
  status: string;
  kind: string | null;
  counterparty_id: string | null;
  counterparty_name: string | null;
  merchant_name: string | null;
  bank_description: string | null;
  mercury_category: string | null;
  note: string | null;
  created_at: string;
  posted_at: string | null;
  estimated_delivery_date: string | null;
  envelope_id: string | null;
  assignment_source: AssignmentSource | null;
  matched_rule_id: string | null;
  raw_json: string;
  updated_at: string;
}

export interface MercuryApiAccount {
  id: string;
  name: string;
  nickname?: string | null;
  kind: string;
  status: string;
  currentBalance: number;
  availableBalance: number;
}

export interface MercuryApiTransaction {
  id: string;
  accountId: string;
  amount: number;
  status: string;
  kind?: string | null;
  counterpartyId?: string | null;
  counterpartyName?: string | null;
  counterpartyNickname?: string | null;
  merchant?: { name?: string | null } | string | null;
  bankDescription?: string | null;
  mercuryCategory?: string | null;
  note?: string | null;
  createdAt: string;
  postedAt?: string | null;
  estimatedDeliveryDate?: string | null;
}

export interface MercuryApiEvent {
  id: string;
  resourceType: string;
  resourceId: string;
  operationType: string;
  resourceVersion?: number | null;
  occurredAt: string;
  changedPaths?: string[];
  mergePatch?: Record<string, unknown>;
  previousValues?: Record<string, unknown>;
}

export interface EnvelopeSummary extends EnvelopeRow {
  balance_cents: number;
  allocated_cents: number;
  spent_cents: number;
  schedule: (DripScheduleRow & {
    next_drip_cents: number;
    remaining_periods: number | null;
    summary: string;
  }) | null;
}
