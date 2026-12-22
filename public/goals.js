// Pure display logic: how goals are grouped and which things need attention.
const RECENT_PURCHASE_DAYS = 14;

/** The server can revoke freshness earlier. Never extend its 25-hour window. */
export function freshnessRemainingMs(sync, now = Date.now()) {
  if (!sync?.fresh) return 0;
  const age = now - Date.parse(sync.last_full_sync_at);
  // The server includes the exact cutoff millisecond.
  return age >= 0 ? Math.max(0, 25 * 3_600_000 + 1 - age) : 0;
}

/** A Checking goal with a deadline is being saved toward; everything else is everyday money. */
export function isSavingGoal(goal) {
  return Boolean(goal.target_date || goal.schedule?.target_date);
}

export function goalTarget(goal) {
  return {
    cents: goal.target_cents || goal.schedule?.target_cents || null,
    date: goal.target_date || goal.schedule?.target_date || null,
  };
}

/**
 * Starting choices for a goal's first auto-fund. Only a goal with a deadline starts on
 * "reach target by date": saving that style gives the goal a deadline, which would move
 * everyday money like groceries under "Saving toward".
 */
export function newScheduleDefaults(goal) {
  const target = goalTarget(goal);
  return {
    mode: target.date ? "target_date" : "fixed_amount",
    cadence: "biweekly",
    target_cents: target.cents,
    target_date: target.date,
  };
}

export function groupGoals(dashboard) {
  const checking = dashboard.envelopes || [];
  return {
    everyday: checking.filter((g) => !isSavingGoal(g)),
    saving: checking.filter(isSavingGoal),
    protected: dashboard.protected_goals || [],
  };
}

/** Mirrors the server's rules for which transactions accept an assignment in the UI. */
export function canAssign(txn) {
  if (txn.account_role !== "primary_checking") return false;
  if (txn.status === "sent") return true;
  return txn.status === "pending" && txn.amount_cents < 0;
}

/**
 * A purchase nobody has sorted yet. Choosing Safe-to-Spend by hand stores
 * assignment_source = "manual" with no goal, so it counts as sorted.
 */
export function needsGoal(txn) {
  return canAssign(txn) && txn.amount_cents < 0 && !txn.envelope_id && !txn.assignment_source;
}

export function attentionItems(dashboard, now = Date.now()) {
  const items = [];
  const goals = [...(dashboard.envelopes || []), ...(dashboard.protected_goals || [])];
  if (!dashboard.sync?.fresh) items.push({ type: "sync" });
  for (const goal of goals) {
    if (goal.balance_cents < 0) items.push({ type: "overspent", goal, cents: -goal.balance_cents });
  }
  const sweep = dashboard.safe_to_spend?.pending_sweep_to_savings_cents || 0;
  if (sweep > 0) items.push({ type: "sweep", cents: sweep });
  for (const goal of goals) {
    if (goal.schedule?.last_skipped_reason) items.push({ type: "skipped", goal });
  }
  const since = now - RECENT_PURCHASE_DAYS * 86_400_000;
  const count = (dashboard.activity || []).filter(
    (t) => needsGoal(t) && Date.parse(t.created_at) >= since,
  ).length;
  if (count > 0) items.push({ type: "unsorted", count });
  return items;
}
