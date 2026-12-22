import { describe, expect, it } from "vitest";
import { attentionItems, canAssign, freshnessRemainingMs, groupGoals, needsGoal, newScheduleDefaults } from "../public/goals.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");

describe("Safe-to-Spend freshness", () => {
  const sync = { fresh: true, last_full_sync_at: "2026-12-21T11:00:00Z" };
  it("expires a cached dashboard just after 25 hours from sync", () => {
    expect(freshnessRemainingMs(sync, NOW - 1000)).toBe(1001);
    expect(freshnessRemainingMs(sync, NOW)).toBe(1);
    expect(freshnessRemainingMs(sync, NOW + 1)).toBe(0);
  });
  it("never revives an invalid or server-rejected snapshot", () => {
    expect(freshnessRemainingMs({ ...sync, fresh: false }, NOW)).toBe(0);
    expect(freshnessRemainingMs({ fresh: true }, NOW)).toBe(0);
    expect(freshnessRemainingMs(sync, NOW - 26 * 3600000)).toBe(0);
  });
});

const txn = (over = {}) => ({
  id: "t",
  account_role: "primary_checking",
  amount_cents: -500,
  status: "sent",
  created_at: "2026-12-20T12:00:00Z",
  envelope_id: null,
  assignment_source: null,
  ...over,
});
const goal = (over = {}) => ({ id: "g", name: "Goal", balance_cents: 100, target_date: null, schedule: null, ...over });
const dash = (over = {}) => ({ sync: { fresh: true }, safe_to_spend: {}, envelopes: [], protected_goals: [], activity: [], ...over });

describe("choosing a goal", () => {
  it("asks only about purchases nobody has sorted", () => {
    expect(needsGoal(txn())).toBe(true);
    expect(needsGoal(txn({ status: "pending" }))).toBe(true);
    expect(needsGoal(txn({ envelope_id: "g", assignment_source: "rule" }))).toBe(false);
    // Deliberately left in Safe-to-Spend.
    expect(needsGoal(txn({ assignment_source: "manual" }))).toBe(false);
  });

  it("never asks about deposits, savings activity, or cancelled purchases", () => {
    expect(needsGoal(txn({ amount_cents: 500 }))).toBe(false);
    expect(needsGoal(txn({ account_role: "protected_savings" }))).toBe(false);
    expect(needsGoal(txn({ status: "cancelled" }))).toBe(false);
    expect(needsGoal(txn({ status: "failed" }))).toBe(false);
  });

  it("lets settled refunds, but not pending deposits, be assigned", () => {
    expect(canAssign(txn({ amount_cents: 500 }))).toBe(true);
    expect(canAssign(txn({ amount_cents: 500, status: "pending" }))).toBe(false);
  });
});

describe("goal groups", () => {
  it("treats a deadline on the goal or its schedule as saving toward something", () => {
    const groups = groupGoals(
      dash({
        envelopes: [
          goal({ id: "groceries", target_cents: 60000 }),
          goal({ id: "trip", target_date: "2027-06-01" }),
          goal({ id: "laptop", schedule: { target_date: "2027-09-01" } }),
        ],
        protected_goals: [goal({ id: "roof", target_date: "2028-05-01" })],
      }),
    );
    expect(groups.everyday.map((g) => g.id)).toEqual(["groceries"]);
    expect(groups.saving.map((g) => g.id)).toEqual(["trip", "laptop"]);
    expect(groups.protected.map((g) => g.id)).toEqual(["roof"]);
  });
});

describe("needs attention", () => {
  it("is empty when nothing needs doing", () => {
    expect(attentionItems(dash({ envelopes: [goal()] }), NOW)).toEqual([]);
  });

  it("lists stale balances, overspending, the savings transfer, skipped funding and recent unsorted purchases", () => {
    const items = attentionItems(
      dash({
        sync: { fresh: false },
        safe_to_spend: { pending_sweep_to_savings_cents: 30000 },
        envelopes: [
          goal({ id: "gas", balance_cents: -1840 }),
          goal({ id: "trip", schedule: { last_skipped_reason: "Not enough" } }),
        ],
        activity: [txn(), txn({ created_at: "2026-11-01T12:00:00Z" }), txn({ assignment_source: "manual" })],
      }),
      NOW,
    );
    expect(items.map((i) => i.type)).toEqual(["sync", "overspent", "sweep", "skipped", "unsorted"]);
    expect(items[1].cents).toBe(1840);
    expect(items[4].count).toBe(1);
  });
});

describe("starting choices for auto-fund", () => {
  it("does not give an everyday goal a deadline", () => {
    const defaults = newScheduleDefaults(goal({ target_cents: 60000 }));
    expect(defaults).toMatchObject({ mode: "fixed_amount", cadence: "biweekly", target_date: null });
  });

  it("works toward the date when the goal has one", () => {
    expect(newScheduleDefaults(goal({ target_cents: 400000, target_date: "2027-06-01" }))).toEqual({
      mode: "target_date",
      cadence: "biweekly",
      target_cents: 400000,
      target_date: "2027-06-01",
    });
  });
});
