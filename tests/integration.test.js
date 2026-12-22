import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { describe, it, expect, afterEach, vi } from "vitest";
import * as budget from "../src/lib/db.ts";
import { runFullSync, applyMercuryEvent } from "../src/lib/sync.ts";
import { createMercuryClient } from "../src/lib/mercury.ts";
import { commit, readRevision } from "../src/lib/revision.ts";
import worker from "../src/index.ts";

// Exercise the actual migration SQL and emulate D1's transactional batch contract.
function database() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON");
  for (const file of ["0001_initial", "0002_integrity", "0003_due_day", "0004_envelope_requests"])
    sql.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  return {
    prepare(query) {
      const stmt = sql.prepare(query);
      let bindings = [];
      return {
        bind(...args) {
          bindings = args;
          return this;
        },
        first() {
          return stmt.get(...bindings) ?? null;
        },
        all() {
          return { results: stmt.all(...bindings) };
        },
        run() {
          return stmt.run(...bindings);
        },
      };
    },
    async batch(statements) {
      sql.exec("BEGIN");
      try {
        const result = statements.map((s) => s.run());
        sql.exec("COMMIT");
        return result;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
const today = new Date().toISOString().slice(0, 10);
const purchase = {
  id: "purchase",
  accountId: "checking",
  amount: -10,
  status: "sent",
  createdAt: today,
  counterpartyName: "Shop",
};
const event = {
  id: "debit",
  resourceType: "transaction",
  resourceId: "purchase",
  operationType: "update",
  occurredAt: today,
};
const account = {
  id: "checking",
  kind: "checking",
  name: "Checking",
  status: "active",
  currentBalance: 100,
  availableBalance: 100,
};
const send = (db, method, path, body) =>
  worker.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { DB: db, DEV_AUTH_BYPASS: "true" },
  );

async function fixture() {
  const db = database();
  const client = {
    getAccounts: async () => [account],
    getTransactions: async () => [],
    getEvents: async () => ({ events: [], nextCursor: null }),
    getTransaction: async () => purchase,
  };
  const sync = () => runFullSync(db, client);
  await sync();
  const { id } = await budget.createEnvelope(db, { name: "Shopping", initial_amount_cents: 2000 });
  const rule = { envelope_id: id, match_type: "counterparty_name", match_value: "Shop" };
  const ruleId = (await budget.createMerchantRule(db, rule)).id;
  const dashboard = () => budget.getDashboardData(db);
  return { db, client, sync, id, rule, ruleId, dashboard };
}
afterEach(() => vi.unstubAllGlobals());

describe("Mercury reconciliation", () => {
  it("reconciles Checking with an assigned debit and ignores duplicate deliveries", async () => {
    const { db, client, dashboard } = await fixture();
    client.getAccounts = async () => [{ ...account, availableBalance: 90 }];
    expect((await dashboard()).safe_to_spend.safe_to_spend_cents).toBe(8000);
    expect((await applyMercuryEvent(db, client, event, "webhook")).applied).toBe(true);
    const after = await dashboard();
    expect(after.envelopes[0].balance_cents).toBe(1000);
    expect(after.safe_to_spend.safe_to_spend_cents).toBe(8000);
    expect((await applyMercuryEvent(db, client, event, "webhook")).deduplicated).toBe(true);
  });
  it("withholds spending guidance when the account endpoint itself lags a debit", async () => {
    const { db, client, dashboard, sync } = await fixture();
    await applyMercuryEvent(db, client, event, "webhook");
    expect((await dashboard()).sync.fresh).toBe(false);
    await expect(budget.runDueDripsInDb(db)).rejects.toThrow(/Sync Mercury/);
    const response = await worker.fetch(new Request("http://localhost/api/dashboard"), {
      DB: db,
      DEV_AUTH_BYPASS: "true",
    });
    expect((await response.json()).safe_to_spend.safe_to_spend_cents).toBeNull();
    expect((await sync()).complete).toBe(false);
    client.getAccounts = async () => [{ ...account, availableBalance: 90 }];
    client.getTransactions = async () => [purchase];
    await sync();
    const confirmed = await dashboard();
    expect(confirmed.sync.fresh).toBe(true);
    expect(confirmed.safe_to_spend.safe_to_spend_cents).toBe(8000);
  });
  it("ignores delayed account patches and reconciles current transactions even for account-first delivery", async () => {
    const { db, client, dashboard } = await fixture();
    client.getAccounts = async () => [{ ...account, availableBalance: 90 }];
    client.getTransactions = async () => [purchase];
    await applyMercuryEvent(
      db,
      client,
      {
        ...event,
        resourceType: "checkingAccount",
        resourceId: "checking",
        mergePatch: { availableBalance: 777 },
      },
      "webhook",
    );
    expect((await dashboard()).safe_to_spend.safe_to_spend_cents).toBe(8000);
  });
  it("applies a cancellation outside the recent window before deduplication", async () => {
    const { db, client, sync, dashboard } = await fixture();
    client.getTransactions = async () => [purchase];
    await sync();
    client.getTransactions = async () => [];
    client.getTransaction = async () => ({ ...purchase, status: "cancelled" });
    client.getEvents = async () => ({ events: [event], nextCursor: "cursor" });
    await sync();
    expect((await dashboard()).envelopes[0].balance_cents).toBe(2000);
    expect((await applyMercuryEvent(db, client, event, "webhook")).deduplicated).toBe(true);
  });
  it("does not checkpoint missing resources or fund from stale balances", async () => {
    const { db, client, sync, dashboard } = await fixture();
    client.getTransaction = async () => null;
    client.getEvents = async () => ({ events: [event], nextCursor: "cursor" });
    await expect(sync()).rejects.toThrow();
    expect(db.prepare("SELECT id FROM mercury_events").first()).toBeNull();
    expect(db.prepare("SELECT value FROM sync_state WHERE key='events_cursor'").first()).toBeNull();
    expect((await dashboard()).sync.fresh).toBe(false);
    await expect(budget.runDueDripsInDb(db)).rejects.toThrow(/Sync Mercury/);
  });
  it("does not label a partial catch-up fresh", async () => {
    const { client, sync, dashboard } = await fixture();
    client.getEvents = async () => ({ events: [event], nextCursor: "next", hasMore: true });
    expect((await sync()).complete).toBe(false);
    expect((await dashboard()).sync.fresh).toBe(false);
  });
  it("preserves balances when a tracked account disappears or changes during sync", async () => {
    const { client, sync, dashboard } = await fixture();
    client.getAccounts = async () => [];
    await expect(sync()).rejects.toThrow();
    client.getAccounts = vi
      .fn()
      .mockResolvedValueOnce([account])
      .mockResolvedValueOnce([{ ...account, availableBalance: 1 }]);
    await expect(sync()).rejects.toThrow();
    expect((await dashboard()).checking.available_balance_cents).toBe(10000);
    expect((await dashboard()).sync.fresh).toBe(false);
  });
  it.each(["transactions", "events"])("continues %s with Mercury's forward cursor", async (key) => {
    const client = createMercuryClient("synthetic");
    const cursor = crypto.randomUUID();
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(Response.json({ [key]: [{ id: cursor }], page: { nextPage: cursor } }))
      .mockResolvedValueOnce(Response.json({ [key]: [{ id: "second" }], page: {} }));
    vi.stubGlobal("fetch", fetchPage);
    if (key === "events") {
      const first = await client.getEvents({ maxPages: 1 });
      const second = await client.getEvents({ startCursor: first.nextCursor });
      expect(second.events).toEqual([{ id: "second" }]);
    } else {
      expect(await client.getTransactions()).toEqual([{ id: cursor }, { id: "second" }]);
    }
    const params = new URL(fetchPage.mock.calls[1][0]).searchParams;
    expect(params.get("start_after")).toBe(cursor);
    expect(params.has("start")).toBe(false);
  });
  it("fails on missing or malformed collections", async () => {
    const client = createMercuryClient("synthetic");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(Response.json({})),
    );
    await expect(client.getAccounts()).rejects.toThrow();
    await expect(client.getTransactions()).rejects.toThrow();
  });
});

describe("budget lifecycle", () => {
  it("rejects savings rules and preserves manual unassignment", async () => {
    const { db, client, sync, dashboard, rule } = await fixture();
    const goal = await budget.createEnvelope(db, {
      name: "Savings",
      account_role: "protected_savings",
    });
    await expect(
      budget.createMerchantRule(db, { ...rule, envelope_id: goal.id }),
    ).rejects.toThrow();
    client.getTransactions = async () => [purchase];
    await sync();
    await budget.assignTransactionEnvelope(db, purchase.id, { envelope_id: null });
    await sync();
    expect((await dashboard()).activity[0]).toMatchObject({
      envelope_id: null,
      assignment_source: "manual",
    });
  });
  it("returns the real upsert id and deactivates a referenced rule", async () => {
    const { db, client, sync, rule, ruleId, dashboard, id } = await fixture();
    expect((await budget.createMerchantRule(db, rule)).id).toBe(ruleId);
    client.getTransactions = async () => [purchase];
    await sync();
    await budget.deleteMerchantRule(db, ruleId);
    expect(await budget.listMerchantRules(db)).toHaveLength(0);
    expect((await dashboard()).activity[0].envelope_id).toBe(id);
  });
  it("funds to the edited goal amount and deadline without resetting the schedule", async () => {
    const { db, id, dashboard } = await fixture();
    const tomorrow = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10);
    await budget.upsertDripSchedule(db, {
      envelope_id: id, cadence: "daily", mode: "target_date",
      target_cents: 10000, target_date: tomorrow,
    });
    await budget.updateEnvelope(db, id, { target_cents: 5000 });
    await budget.updateEnvelope(db, id, { target_date: today });
    await expect(budget.updateEnvelope(db, id, { target_date: null })).rejects.toThrow(/auto-fund/i);
    expect((await budget.runDueDripsInDb(db)).totalDrippedCents).toBe(3000);
    expect((await dashboard()).envelopes[0]).toMatchObject({
      balance_cents: 5000, target_date: today, schedule: { next_run_date: tomorrow },
    });
  });
  it.each([null, 10000])("respects the fixed schedule cap setting (%s) on goal edits", async (cap) => {
    const { db, id } = await fixture();
    await budget.upsertDripSchedule(db, {
      envelope_id: id, cadence: "daily", mode: "fixed_amount",
      amount_cents: 4000, target_cents: cap,
    });
    await budget.updateEnvelope(db, id, { target_cents: 5000 });
    expect((await budget.runDueDripsInDb(db)).totalDrippedCents).toBe(cap ? 3000 : 4000);
  });
  it("does not replay earlier dates on edit and archives funded schedules", async () => {
    const { db, id, dashboard } = await fixture();
    const schedule = {
      envelope_id: id,
      cadence: "monthly",
      mode: "fixed_amount",
      amount_cents: 100,
      anchor_date: "2020-01-01",
    };
    const saved = await budget.upsertDripSchedule(db, schedule);
    await budget.upsertDripSchedule(db, { ...schedule, cadence: "daily" });
    expect((await budget.runDueDripsInDb(db)).entriesCreated).toBe(1);
    expect((await budget.runDueDripsInDb(db)).entriesCreated).toBe(0);
    await budget.deleteDripSchedule(db, saved.id);
    expect((await dashboard()).envelopes[0]).toMatchObject({ balance_cents: 2100, schedule: null });
  });
  it("replays funded goal creation once and rejects a changed amount or due day", async () => {
    const { db, dashboard } = await fixture();
    const goal = { name: "Water", due_day: 5, initial_amount_cents: 500, request_id: "water" };
    const post = (body) => send(db, "POST", "/api/envelopes", body);
    const created = await (await post(goal)).json();
    expect(created.id).toBeTruthy();
    expect(await (await post(goal)).json()).toEqual(created);
    expect((await post({ ...goal, initial_amount_cents: 501 })).status).toBe(400);
    expect((await post({ ...goal, due_day: 6 })).status).toBe(400);
    expect((await dashboard()).envelopes.filter((e) => e.name === goal.name)).toMatchObject([
      { id: created.id, balance_cents: 500 },
    ]);
  });
  it("rolls back the goal and initial funding if recording the request fails", async () => {
    const db = database();
    db.prepare(
      "CREATE TRIGGER test_abort BEFORE INSERT ON envelope_requests BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    ).run();
    const goal = { name: "Water", initial_amount_cents: 500, request_id: "water" };
    await expect(budget.createEnvelope(db, goal)).rejects.toThrow("test failure");
    expect(db.prepare("SELECT id FROM envelopes").first()).toBeNull();
    expect(db.prepare("SELECT id FROM ledger_entries").first()).toBeNull();
    db.prepare("DROP TRIGGER test_abort").run();
    expect((await budget.createEnvelope(db, goal)).id).toBeTruthy();
  });
  it("deduplicates a retried transfer and rejects stale financial writes", async () => {
    const { db, id, dashboard } = await fixture();
    const revision = await readRevision(db);
    const transfer = {
      from_id: "safe_to_spend",
      to_id: id,
      amount_cents: 100,
      request_id: "retry",
    };
    const result = await budget.executeVirtualTransfer(db, transfer);
    expect(await budget.executeVirtualTransfer(db, transfer)).toEqual(result);
    await expect(commit(db, revision, [db.prepare("DELETE FROM ledger_entries")])).rejects.toThrow(
      /budget_conflict/,
    );
    expect((await dashboard()).envelopes[0].balance_cents).toBe(2100);
  });
  it("restricts retroactive matching to eligible, never-assigned purchases", async () => {
    const { db, id, client, sync, ruleId, dashboard } = await fixture();
    await budget.deleteMerchantRule(db, ruleId);
    client.getTransactions = async () => [
      purchase,
      { ...purchase, id: "pending", status: "pending", amount: 15 },
      { ...purchase, id: "other" },
    ];
    await sync();
    const result = await budget.assignTransactionEnvelope(db, purchase.id, {
      envelope_id: id,
      remember_rule: true,
      apply_to_existing: true,
    });
    expect(result.retroactively_matched).toBe(1);
    expect((await dashboard()).activity.find((t) => t.id === "pending").envelope_id).toBeNull();
  });
  it("rejects invalid calendar dates, amounts and cross-origin writes", async () => {
    const { db } = await fixture();
    const request = (body, origin = "http://localhost") =>
      worker.fetch(
        new Request("http://localhost/api/envelopes", {
          method: "POST",
          headers: { origin, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Test", ...body }),
        }),
        { DB: db, DEV_AUTH_BYPASS: "true" },
      );
    expect((await request({ target_date: "2025-02-29" })).status).toBe(400);
    expect((await request({ target_cents: 1.2 })).status).toBe(400);
    expect(await request({}, "https://other.example")).toHaveProperty("status", 403);
    expect((await request({ target_date: "2028-02-29" })).status).toBe(201);
  });
});

it("skips cron funding if the bank is unavailable even after a recent success", async () => {
  const { db, id } = await fixture();
  await budget.upsertDripSchedule(db, {
    envelope_id: id,
    cadence: "daily",
    mode: "fixed_amount",
    amount_cents: 100,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("synthetic upstream failure", { status: 503 })),
  );
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const tasks = [];
  try {
    await worker.scheduled(
      {},
      { DB: db, MERCURY_API_TOKEN: "synthetic" },
      { waitUntil: (t) => tasks.push(t) },
    );
    await Promise.all(tasks);
    expect(log).toHaveBeenCalledWith("cron_sync_failed");
    expect(
      db.prepare("SELECT id FROM ledger_entries WHERE schedule_id IS NOT NULL").first(),
    ).toBeNull();
  } finally {
    log.mockRestore();
  }
});

it("paginates identical transaction timestamps without gaps", async () => {
  const { db, client, sync } = await fixture();
  client.getTransactions = async () => [purchase, { ...purchase, id: "other" }];
  await sync();
  const [first] = await budget.listTransactions(db, { limit: 1 });
  const [second] = await budget.listTransactions(db, {
    limit: 1,
    before: first.created_at,
    beforeId: first.id,
  });
  expect([first.id, second.id]).toEqual(["purchase", "other"]);
});

describe("independent review regressions", () => {
  it("uses a past start date as cadence only when creating a schedule", async () => {
    const { db, id } = await fixture();
    await budget.upsertDripSchedule(db, {
      envelope_id: id,
      mode: "fixed_amount",
      amount_cents: 2500,
      cadence: "daily",
      anchor_date: "2020-01-01",
    });
    expect((await budget.listSchedules(db))[0].next_run_date).toBe(today);
    expect(await budget.runDueDripsInDb(db)).toMatchObject({
      entriesCreated: 1,
      totalDrippedCents: 2500,
    });
  });
  it("requires a clean pull after historical repairs without starting a false hold", async () => {
    const { db, client, dashboard, sync } = await fixture();
    for (let i = 0; i < 11; i++)
      db.prepare("INSERT INTO pending_reconciliation VALUES (?)").bind(`old-${i}`).run();
    client.getTransaction = async (id) => ({ ...purchase, id, amount: -1 });
    client.getTransactions = async () => [{ ...purchase, id: "old-10", amount: -1 }];
    for (let i = 0; i < 2; i++) {
      expect((await sync()).complete).toBe(false);
      expect((await dashboard()).sync.fresh).toBe(false);
      expect(
        db.prepare("SELECT value FROM sync_state WHERE key='checking_discrepancy'").first(),
      ).toBeNull();
    }
    expect((await sync()).complete).toBe(true);
    expect((await dashboard()).envelopes[0].balance_cents).toBe(900);
  });
  it("does not mask current event movement during a repair", async () => {
    const { db, client, sync } = await fixture();
    db.prepare("INSERT INTO pending_reconciliation VALUES (?)").bind(purchase.id).run();
    client.getEvents = async () => ({ events: [event], nextCursor: null });
    await sync();
    expect(
      db.prepare("SELECT value FROM sync_state WHERE key='checking_discrepancy'").first().value,
    ).toBe("1000");
    expect((await sync()).complete).toBe(false);
  });
  it("stops after two revision conflicts without committing stale error metadata", async () => {
    const { db, sync, dashboard } = await fixture();
    const batch = vi.spyOn(db, "batch").mockRejectedValue(new Error("budget_conflict"));
    await expect(sync()).rejects.toThrow("budget_conflict");
    expect(batch).toHaveBeenCalledTimes(2);
    expect((await dashboard()).sync.fresh).toBe(true);
  });
  it("rejects malformed events before changing budget state", async () => {
    const { db, client } = await fixture();
    const revision = await readRevision(db);
    await expect(applyMercuryEvent(db, client, { ...event, id: "" }, "webhook")).rejects.toThrow(
      "Invalid event",
    );
    expect(await readRevision(db)).toBe(revision);
  });
  it("rolls back the default goal on invalid transfers and failed ledger writes", async () => {
    const { db, dashboard } = await fixture();
    const transfer = {
      from_id: "safe_to_spend",
      to_id: "protected_goals_default",
      amount_cents: 100,
      request_id: "atomic",
    };
    await expect(
      budget.executeVirtualTransfer(db, { ...transfer, from_id: "missing" }),
    ).rejects.toThrow(/not found/);
    expect((await dashboard()).protected_goals).toHaveLength(0);
    db.prepare(
      "CREATE TRIGGER test_abort BEFORE INSERT ON ledger_entries BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    ).run();
    await expect(budget.executeVirtualTransfer(db, transfer)).rejects.toThrow("test failure");
    expect((await dashboard()).protected_goals).toHaveLength(0);
    db.prepare("DROP TRIGGER test_abort").run();
    const group = await budget.executeVirtualTransfer(db, transfer);
    expect(await budget.executeVirtualTransfer(db, transfer)).toEqual(group);
    expect((await dashboard()).protected_goals).toMatchObject([{ balance_cents: 100 }]);
  });
  it("keeps protected envelopes as goals during edits", async () => {
    const { db, dashboard } = await fixture();
    const goal = await budget.createEnvelope(db, {
      name: "Original",
      account_role: "protected_savings",
    });
    await budget.updateEnvelope(db, goal.id, { kind: "expense", name: "Updated" });
    expect((await dashboard()).protected_goals[0]).toMatchObject({ kind: "goal", name: "Updated" });
  });
});

it("rejects impossible and out-of-range dates in the schedule service", async () => {
  const { db, id } = await fixture();
  for (const anchor_date of ["0001-01-01", "2026-02-29", "2026-99-99"]) {
    await expect(
      budget.upsertDripSchedule(db, {
        envelope_id: id,
        mode: "fixed_amount",
        cadence: "weekly",
        anchor_date,
        amount_cents: 100,
      }),
    ).rejects.toThrow(/anchor date/);
  }
});

describe("monthly due day", () => {
  const dueDay = async (db, id) =>
    (await budget.getDashboardData(db)).envelopes.find((e) => e.id === id).due_day;

  it("saves, keeps through unrelated edits, changes and clears", async () => {
    const { db } = await fixture();
    const { id } = await (await send(db, "POST", "/api/envelopes", { name: "Water", due_day: 5 })).json();
    expect(await dueDay(db, id)).toBe(5);
    await send(db, "PATCH", `/api/envelopes/${id}`, { name: "Water bill" });
    expect(await dueDay(db, id)).toBe(5);
    await send(db, "PATCH", `/api/envelopes/${id}`, { due_day: 31 });
    expect(await dueDay(db, id)).toBe(31);
    await send(db, "PATCH", `/api/envelopes/${id}`, { due_day: null });
    expect(await dueDay(db, id)).toBeNull();
  });

  it("rejects days that don't exist, in the API and the database", async () => {
    const { db, id } = await fixture();
    for (const due_day of [0, 32, 5.5, "5"]) {
      expect((await send(db, "PATCH", `/api/envelopes/${id}`, { due_day })).status).toBe(400);
    }
    await expect(budget.updateEnvelope(db, id, { due_day: 32 })).rejects.toThrow();
    expect(await dueDay(db, id)).toBeNull();
  });
});

describe("activity filters", () => {
  async function history() {
    const fx = await fixture();
    fx.client.getAccounts = async () => [
      account,
      { ...account, id: "savings", kind: "savings", name: "Savings" },
    ];
    const txn = (id, amount, createdAt, extra = {}) => ({
      ...purchase,
      id,
      amount,
      createdAt,
      counterpartyName: id,
      ...extra,
    });
    fx.client.getTransactions = async () => [
      txn("oct", -5, "2026-10-31T12:00:00.000Z"),
      txn("nov-shop", -20, "2026-11-10T12:00:00.000Z", { counterpartyName: "Shop" }),
      txn("nov-cafe", -7, "2026-11-11T12:00:00.000Z"),
      txn("nov-pay", 100, "2026-11-12T12:00:00.000Z"),
      txn("nov-pending-pay", 50, "2026-11-13T12:00:00.000Z", { status: "pending" }),
      txn("nov-failed", -99, "2026-11-14T12:00:00.000Z", { status: "failed" }),
      txn("nov-move", -30, "2026-11-15T12:00:00.000Z", { kind: "internalTransfer" }),
      txn("late", -3, "2026-11-30T12:00:00.000Z", { postedAt: "2026-12-02T12:00:00.000Z" }),
    ];
    await fx.sync();
    const get = async (query) => {
      const res = await worker.fetch(new Request(`http://localhost/api/transactions?${query}`), {
        DB: fx.db,
        DEV_AUTH_BYPASS: "true",
      });
      return { status: res.status, ...(await res.json()) };
    };
    return { ...fx, get };
  }
  const NOV = "since=2026-11-01T00:00:00.000Z&until=2026-12-01T00:00:00.000Z";

  it("filters by the date shown and totals only money that counts", async () => {
    const { get } = await history();
    const res = await get(`summary=1&${NOV}`);
    expect(res.transactions.map((t) => t.id)).toEqual([
      "nov-move",
      "nov-failed",
      "nov-pending-pay",
      "nov-pay",
      "nov-cafe",
      "nov-shop",
    ]);
    expect(res.summary).toEqual({ count: 6, out_cents: 2700, in_cents: 10000 });
  });

  it("combines direction and goal, and totals past the first page", async () => {
    const { get, id } = await history();
    const out = await get(`summary=1&direction=out&limit=1&${NOV}`);
    expect(out.transactions).toHaveLength(1);
    expect(out.summary).toEqual({ count: 4, out_cents: 2700, in_cents: 0 });
    const goal = await get(`summary=1&envelope_id=${id}&${NOV}`);
    expect(goal.transactions.map((t) => t.id)).toEqual(["nov-shop"]);
    const last = out.transactions[0];
    const next = await get(
      `summary=1&direction=out&limit=1&${NOV}&before=${last.created_at}&before_id=${last.id}`,
    );
    expect(next.transactions[0].id).toBe("nov-failed");
    expect(next.summary.count).toBe(4);
  });

  it("finds only purchases that still need a goal", async () => {
    const { get, db } = await history();
    await budget.assignTransactionEnvelope(db, "nov-cafe", { envelope_id: null });
    const ids = (await get("needs_goal=1")).transactions.map((t) => t.id);
    expect(ids).toContain("oct");
    for (const id of ["nov-shop", "nov-cafe", "nov-pay", "nov-failed"]) expect(ids).not.toContain(id);
  });

  it("returns an empty total and rejects bad filters", async () => {
    const { get } = await history();
    expect((await get("summary=1&search=nothing")).summary).toEqual({ count: 0, out_cents: 0, in_cents: 0 });
    for (const q of ["since=yesterday", "until=2026-11-01", "direction=sideways"]) {
      expect((await get(q)).status).toBe(400);
    }
  });
});

describe("Tailscale Serve writes and CSRF checks", () => {
  it("accepts same-origin HTTPS writes proxied over HTTP and rejects other sites", async () => {
    const db = database();
    const env = {
      DB: db,
      TAILSCALE_HOST: "my-mac.tail1234.ts.net",
      OWNER_EMAIL: "owner@example.com",
    };
    const post = (headers) =>
      worker.fetch(
        new Request("http://my-mac.tail1234.ts.net/api/envelopes", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Tailscale-User-Login": "owner@example.com",
            ...headers,
          },
          body: JSON.stringify({ name: "Groceries" }),
        }),
        env,
      );

    // Authorized browser write through Tailscale Serve (HTTPS Origin, local HTTP proxy)
    const ok = await post({
      Origin: "https://my-mac.tail1234.ts.net",
      "Sec-Fetch-Site": "same-origin",
    });
    expect(ok.status).toBe(201);

    // `wrangler dev` rewrites the browser's https:// Origin to http:// before the Worker sees it
    const rewritten = await post({
      Origin: "http://my-mac.tail1234.ts.net",
      "Sec-Fetch-Site": "same-origin",
    });
    expect(rewritten.status).toBe(201);

    // Other sites, other hosts on the tailnet, cross-site fetches, and unauthorized logins all fail
    expect((await post({ Origin: "https://evil.example.com" })).status).toBe(403);
    expect((await post({ Origin: "https://other.tail1234.ts.net" })).status).toBe(403);
    expect(
      (
        await post({
          Origin: "https://my-mac.tail1234.ts.net",
          "Sec-Fetch-Site": "cross-site",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post({
          "Tailscale-User-Login": "stranger@example.com",
          Origin: "https://my-mac.tail1234.ts.net",
        })
      ).status,
    ).toBe(403);
  });
});
