import type { MerchantRuleRow, RuleMatchType } from "./types.ts";

export function normalizeMerchantText(value: string | null | undefined): string {
  if (!value) return "";
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export interface MatchableTransaction {
  counterparty_id: string | null;
  counterparty_name: string | null;
  merchant_name: string | null;
  bank_description: string | null;
}

const TYPE_RANK: Record<RuleMatchType, number> = {
  counterparty_id: 1,
  counterparty_name: 2,
  description_contains: 3,
};

/**
 * Deterministically finds the highest-priority active rule matching a transaction.
 * Order: explicit priority ASC, then specificity (counterparty_id -> counterparty_name -> description_contains),
 * then longer match_value first, then created_at ASC.
 */
export function matchTransactionToRule(
  txn: MatchableTransaction,
  rules: ReadonlyArray<MerchantRuleRow>,
): MerchantRuleRow | null {
  const activeRules = rules
    .filter((r) => r.active === 1)
    .slice()
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      const rankDiff = TYPE_RANK[a.match_type] - TYPE_RANK[b.match_type];
      if (rankDiff !== 0) return rankDiff;
      if (a.match_value.length !== b.match_value.length) {
        return b.match_value.length - a.match_value.length;
      }
      return a.created_at.localeCompare(b.created_at);
    });

  const normCounterparty = normalizeMerchantText(txn.counterparty_name);
  const normMerchant = normalizeMerchantText(txn.merchant_name);
  const normDescription = normalizeMerchantText(txn.bank_description);
  const combinedText = [normCounterparty, normMerchant, normDescription]
    .filter(Boolean)
    .join(" ");

  for (const rule of activeRules) {
    if (rule.match_type === "counterparty_id") {
      if (txn.counterparty_id && txn.counterparty_id === rule.match_value) {
        return rule;
      }
    } else if (rule.match_type === "counterparty_name") {
      const target = normalizeMerchantText(rule.match_value);
      if (target && (normCounterparty === target || normMerchant === target)) {
        return rule;
      }
    } else if (rule.match_type === "description_contains") {
      const needle = normalizeMerchantText(rule.match_value);
      if (needle && combinedText.includes(needle)) {
        return rule;
      }
    }
  }

  return null;
}

export interface InferredRule {
  match_type: RuleMatchType;
  match_value: string;
  display_label: string;
}

export function inferRuleForTransaction(txn: MatchableTransaction): InferredRule | null {
  const display =
    txn.merchant_name?.trim() ||
    txn.counterparty_name?.trim() ||
    txn.bank_description?.trim() ||
    "";

  if (txn.counterparty_id && txn.counterparty_id.trim()) {
    return {
      match_type: "counterparty_id",
      match_value: txn.counterparty_id.trim(),
      display_label: display || txn.counterparty_id.trim(),
    };
  }
  const normName = normalizeMerchantText(txn.merchant_name || txn.counterparty_name);
  if (normName) {
    return {
      match_type: "counterparty_name",
      match_value: normName,
      display_label: display || normName,
    };
  }
  const normDesc = normalizeMerchantText(txn.bank_description);
  if (normDesc) {
    return {
      match_type: "description_contains",
      match_value: normDesc,
      display_label: display || normDesc,
    };
  }
  return null;
}
