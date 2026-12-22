import { afterEach, describe, expect, it, vi } from "vitest";
import { authorizeRequest, verifyMercuryWebhookSignature } from "../src/lib/auth.ts";
import {
  firstRunOnOrAfter,
  computeDripAmountCents,
  countRemainingPeriods,
  nextRunDateIso,
} from "../src/lib/drips.ts";
import {
  buildTransferEntries,
  computeEnvelopeBalance,
  computeSafeToSpend,
  dollarsToCents,
  SAFE_TO_SPEND_ID,
} from "../src/lib/ledger.ts";
import { inferRuleForTransaction, matchTransactionToRule } from "../src/lib/rules.ts";
import type { MerchantRuleRow } from "../src/lib/types.ts";

describe("Safe-to-Spend and envelope ledger math", () => {
  it("converts dollar floats cleanly to integer cents", () => {
    expect(dollarsToCents(19.99)).toBe(1999);
    expect(dollarsToCents(-64.18)).toBe(-6418);
    expect(dollarsToCents(0.1 + 0.2)).toBe(30);
  });

  it("keeps Safe-to-Spend unchanged on normal envelope spending and reduces on unassigned spending", () => {
    // Checking starts at $1,000, Groceries funded with $400
    const groceries = computeEnvelopeBalance({
      id: "groceries",
      ledgerDeltaCents: 40000,
      assignedTransactions: [{ status: "pending", amount_cents: -6418 }],
    });
    expect(groceries.balance_cents).toBe(33582);

    // Mercury available balance dropped by $64.18 (to $935.82)
    const sts = computeSafeToSpend({
      checkingAvailableCents: 93582,
      checkingCurrentCents: 100000,
      envelopeBalancesCents: [groceries.balance_cents],
      checkingTransactions: [
        { status: "pending", amount_cents: -6418 },
        { status: "pending", amount_cents: 1000 }, // pending incoming $10 transfer
      ],
    });

    expect(sts.safe_to_spend_cents).toBe(60000);
    expect(sts.reserved_in_envelopes_cents).toBe(33582);
    expect(sts.pending_incoming_cents).toBe(1000);
  });

  it("shows negative balance on overspent envelope while absorbing shortfall into Safe-to-Spend without double-counting", () => {
    // Rent = $500, Groceries = $100, Checking = $1,000 -> StS = $400
    // Spend $120 at Corner Market -> Checking = $880, Groceries = -$20
    const rent = computeEnvelopeBalance({
      id: "rent",
      ledgerDeltaCents: 50000,
      assignedTransactions: [],
    });
    const groceriesOver = computeEnvelopeBalance({
      id: "groceries",
      ledgerDeltaCents: 10000,
      assignedTransactions: [{ status: "sent", amount_cents: -12000 }],
    });
    expect(groceriesOver.balance_cents).toBe(-2000);

    const stsAfterOverspend = computeSafeToSpend({
      checkingAvailableCents: 88000,
      checkingCurrentCents: 88000,
      envelopeBalancesCents: [rent.balance_cents, groceriesOver.balance_cents],
      checkingTransactions: [],
    });
    expect(stsAfterOverspend.reserved_in_envelopes_cents).toBe(50000);
    expect(stsAfterOverspend.overspent_envelopes_cents).toBe(2000);
    expect(stsAfterOverspend.safe_to_spend_cents).toBe(38000);

    // Cover the $20 overage from Safe-to-Spend -> Groceries returns to $0, StS stays $380
    const groceriesCovered = computeEnvelopeBalance({
      id: "groceries",
      ledgerDeltaCents: 12000,
      assignedTransactions: [{ status: "sent", amount_cents: -12000 }],
    });
    expect(groceriesCovered.balance_cents).toBe(0);

    const stsAfterCover = computeSafeToSpend({
      checkingAvailableCents: 88000,
      checkingCurrentCents: 88000,
      envelopeBalancesCents: [rent.balance_cents, groceriesCovered.balance_cents],
      checkingTransactions: [],
    });
    expect(stsAfterCover.safe_to_spend_cents).toBe(38000);
  });

  it("ignores cancelled/failed transactions and uncleared pending incoming credits on envelopes", () => {
    const env = computeEnvelopeBalance({
      id: "dining",
      ledgerDeltaCents: 10000,
      assignedTransactions: [
        { status: "cancelled", amount_cents: -2500 },
        { status: "failed", amount_cents: -1500 },
        { status: "pending", amount_cents: 5000 }, // pending incoming refund not settled yet
        { status: "sent", amount_cents: -4800 }, // settled charge with tip
      ],
    });
    expect(env.balance_cents).toBe(5200);
  });

  it("validates virtual transfers cleanly", () => {
    const okMove = buildTransferEntries({
      fromId: SAFE_TO_SPEND_ID,
      toId: "groceries",
      amountCents: 25000,
    });
    expect(okMove).toEqual({
      ok: true,
      entries: [{ envelope_id: "groceries", delta_cents: 25000 }],
    });

    const envToEnv = buildTransferEntries({
      fromId: "dining",
      toId: "groceries",
      amountCents: 5000,
    });
    expect(envToEnv).toEqual({
      ok: true,
      entries: [
        { envelope_id: "dining", delta_cents: -5000 },
        { envelope_id: "groceries", delta_cents: 5000 },
      ],
    });

    expect(
      buildTransferEntries({ fromId: "groceries", toId: "groceries", amountCents: 100 }).ok,
    ).toBe(false);
    expect(
      buildTransferEntries({ fromId: SAFE_TO_SPEND_ID, toId: "groceries", amountCents: -50 }).ok,
    ).toBe(false);
  });

  it("tracks virtual Protected Goals transfers and clears sweep reminder with zero drift after real Mercury Savings transfer", () => {
    // Step 1: Checking $1,000, Savings $0, Groceries $200, Protected Goal moved $300 virtually
    const beforeSweep = computeSafeToSpend({
      checkingAvailableCents: 100000,
      checkingCurrentCents: 100000,
      envelopeBalancesCents: [20000],
      checkingTransactions: [],
      protectedGoalBalancesCents: [30000],
      savingsAvailableCents: 0,
    });
    expect(beforeSweep.protected_goals_total_cents).toBe(30000);
    expect(beforeSweep.pending_sweep_to_savings_cents).toBe(30000);
    expect(beforeSweep.excess_in_savings_cents).toBe(0);
    expect(beforeSweep.safe_to_spend_cents).toBe(50000);

    // Step 2: User transfers real $300 from Checking to Savings in Mercury -> Checking $700, Savings $300
    const afterSweep = computeSafeToSpend({
      checkingAvailableCents: 70000,
      checkingCurrentCents: 70000,
      envelopeBalancesCents: [20000],
      checkingTransactions: [],
      protectedGoalBalancesCents: [30000],
      savingsAvailableCents: 30000,
    });
    expect(afterSweep.pending_sweep_to_savings_cents).toBe(0);
    expect(afterSweep.excess_in_savings_cents).toBe(0);
    expect(afterSweep.safe_to_spend_cents).toBe(50000); // Zero drift!

    // Step 3: Savings earns $1.25 interest -> stays isolated from Checking Safe-to-Spend
    const afterInterest = computeSafeToSpend({
      checkingAvailableCents: 70000,
      checkingCurrentCents: 70000,
      envelopeBalancesCents: [20000],
      checkingTransactions: [],
      protectedGoalBalancesCents: [30000],
      savingsAvailableCents: 30125,
    });
    expect(afterInterest.pending_sweep_to_savings_cents).toBe(0);
    expect(afterInterest.excess_in_savings_cents).toBe(125);
    expect(afterInterest.safe_to_spend_cents).toBe(50000);

    // Step 4: User moves $100 back from Protected Goals to Safe-to-Spend (before transferring back in Mercury)
    const afterPullBack = computeSafeToSpend({
      checkingAvailableCents: 70000,
      checkingCurrentCents: 70000,
      envelopeBalancesCents: [20000],
      checkingTransactions: [],
      protectedGoalBalancesCents: [20000],
      savingsAvailableCents: 30000,
    });
    expect(afterPullBack.pending_sweep_to_savings_cents).toBe(0);
    expect(afterPullBack.excess_in_savings_cents).toBe(10000); // Reminder to move $100 back to Checking
    expect(afterPullBack.safe_to_spend_cents).toBe(50000); // Never overstates actual Checking cash!
  });
});

describe("Automated drip schedules", () => {
  it("computes daily drips for $500 over 6 months and hits the exact target on the final day", () => {
    const schedule = {
      mode: "target_date" as const,
      cadence: "daily" as const,
      amount_cents: null,
      target_cents: 50000,
      target_date: "2027-06-21",
      anchor_date: "2026-12-21",
      stop_at_target: 1,
    };

    const periods = countRemainingPeriods("2026-12-21", "2027-06-21", "daily", "2026-12-21");
    expect(periods).toBe(183);

    const day1 = computeDripAmountCents(schedule, 0, "2026-12-21");
    expect(day1.amountCents).toBe(274); // $2.74/day

    // Simulate running all 183 days — balance lands on exactly $500.00
    let balance = 0;
    let cursor = "2026-12-21";
    for (let i = 0; i < periods; i++) {
      const { amountCents } = computeDripAmountCents(schedule, balance, cursor);
      balance += amountCents;
      cursor = nextRunDateIso(cursor, "daily", "2026-12-21");
    }
    expect(balance).toBe(50000);
  });

  it("advances semimonthly and month-end monthly cadences cleanly", () => {
    expect(nextRunDateIso("2026-12-01", "semimonthly", "2026-12-01")).toBe("2026-12-15");
    expect(nextRunDateIso("2026-12-15", "semimonthly", "2026-12-01")).toBe("2027-01-01");
    expect(nextRunDateIso("2027-01-31", "monthly", "2027-01-31")).toBe("2027-02-28");
    expect(nextRunDateIso("2027-02-28", "monthly", "2027-01-31")).toBe("2027-03-31");
  });
});

describe("Merchant auto-matching rules", () => {
  const rules: MerchantRuleRow[] = [
    {
      id: "r1",
      envelope_id: "groceries",
      match_type: "description_contains",
      match_value: "corner market",
      priority: 100,
      active: 1,
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-21T00:00:00Z",
    },
    {
      id: "r2",
      envelope_id: "fuel",
      match_type: "counterparty_name",
      match_value: "corner market fuel center",
      priority: 100,
      active: 1,
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-21T00:00:00Z",
    },
  ];

  it("prefers more specific exact counterparty_name over substring rule", () => {
    const fuelMatch = matchTransactionToRule(
      {
        counterparty_id: null,
        counterparty_name: "Corner Market Fuel Center",
        merchant_name: null,
        bank_description: "CORNER MARKET FUEL CENTER #42",
      },
      rules,
    );
    expect(fuelMatch?.envelope_id).toBe("fuel");

    const groceryMatch = matchTransactionToRule(
      {
        counterparty_id: null,
        counterparty_name: "Corner Market #19 Springfield",
        merchant_name: null,
        bank_description: "POS DEBIT CORNER MARKET #19",
      },
      rules,
    );
    expect(groceryMatch?.envelope_id).toBe("groceries");
  });

  it("infers counterparty_id when present and normalized merchant name otherwise", () => {
    expect(
      inferRuleForTransaction({
        counterparty_id: "cp_123",
        counterparty_name: "Corner Market",
        merchant_name: null,
        bank_description: null,
      }),
    ).toEqual({
      match_type: "counterparty_id",
      match_value: "cp_123",
      display_label: "Corner Market",
    });
  });
});

describe("Auth and Mercury webhook HMAC verification", () => {
  it("fails closed when Access is configured even if DEV_AUTH_BYPASS is true", async () => {
    const req = new Request("https://budget.example.com/api/dashboard");
    const res = await authorizeRequest(req, {
      DEV_AUTH_BYPASS: "true",
      ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
      ACCESS_AUD: "aud-123",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
  });

  it("allows local dev bypass only when no Access config is present", async () => {
    const req = new Request("http://127.0.0.1:8787/api/dashboard");
    const res = await authorizeRequest(req, { DEV_AUTH_BYPASS: "true" });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("dev_bypass");
  });

  it("lets in only allowed Tailscale logins, only at the configured address", async () => {
    const env = {
      TAILSCALE_HOST: "my-mac.tail1234.ts.net",
      OWNER_EMAIL: "owner@example.com",
      ALLOWED_EMAILS: "partner@example.com",
    };
    const ask = (login: string | null, overrides = {}, host = "my-mac.tail1234.ts.net") =>
      authorizeRequest(
        new Request(`https://${host}/api/dashboard`, {
          headers: login ? { "Tailscale-User-Login": login } : {},
        }),
        { ...env, ...overrides },
      );
    expect(await ask("Owner@example.com")).toMatchObject({
      ok: true,
      email: "owner@example.com",
      mode: "tailscale",
    });
    expect((await ask("partner@example.com")).ok).toBe(true);
    expect((await ask("stranger@example.com")).status).toBe(403);
    expect((await ask(null)).status).toBe(401); // Funnel visitors have no login
    expect((await ask(null, { DEV_AUTH_BYPASS: "true" })).ok).toBe(false);
    expect((await ask("owner@example.com", {}, "other.tail1234.ts.net")).ok).toBe(false);
    expect((await ask("owner@example.com", { TAILSCALE_HOST: undefined })).ok).toBe(false);
    expect((await ask("owner@example.com", { OWNER_EMAIL: "", ALLOWED_EMAILS: "" })).ok).toBe(false);
    // Cloudflare Access always wins: a Tailscale header can't stand in for its sign-in.
    for (const access of [
      { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" },
      { ACCESS_AUD: "aud" },
    ]) {
      expect((await ask("owner@example.com", access)).ok).toBe(false);
    }
  });

  it("refuses the local bypass to visitors forwarded by a tunnel", async () => {
    for (const header of ["X-Forwarded-For", "X-Forwarded-Host", "Forwarded", "Tailscale-User-Login"]) {
      const req = new Request("http://localhost:8787/api/dashboard", { headers: { [header]: "x" } });
      expect((await authorizeRequest(req, { DEV_AUTH_BYPASS: "true" })).ok).toBe(false);
    }
  });

  it("verifies valid HMAC-SHA256 webhook signatures and rejects tampered payloads", async () => {
    const secret = "whsec_test_secret_123";
    const body = JSON.stringify({ id: "ev_1", resourceType: "transaction", resourceId: "tx_1" });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBuf = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${timestamp}.${body}`),
    );
    const sigHex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const valid = await verifyMercuryWebhookSignature(body, `t=${timestamp},v1=${sigHex}`, secret);
    expect(valid).toBe(true);

    const tampered = await verifyMercuryWebhookSignature(
      body + " ",
      `t=${timestamp},v1=${sigHex}`,
      secret,
    );
    expect(tampered).toBe(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("accepts a valid RS256 Cloudflare Access JWT for the owner and rejects wrong email, wrong aud, expired, and tampered tokens", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pubJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
    const kid = "test-kid-1";

    const toBase64Url = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");

    async function signJwt(
      payload: Record<string, unknown>,
      tamper = false,
      signingKid = kid,
    ): Promise<string> {
      const header = toBase64Url(
        new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: signingKid })),
      );
      const body = toBase64Url(
        new TextEncoder().encode(
          JSON.stringify({ iss: "https://testteam.cloudflareaccess.com", ...payload }),
        ),
      );
      const sigBuf = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keyPair.privateKey,
        new TextEncoder().encode(`${header}.${body}`),
      );
      const sigBytes = new Uint8Array(sigBuf);
      if (tamper && sigBytes[0] !== undefined) {
        sigBytes[0] ^= 0xff;
      }
      return `${header}.${body}.${toBase64Url(sigBytes)}`;
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ keys: [{ ...pubJwk, kid, alg: "RS256" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );

    const env = {
      ACCESS_TEAM_DOMAIN: "testteam.cloudflareaccess.com",
      ACCESS_AUD: "aud-simple-mercury",
      OWNER_EMAIL: "owner@example.com, partner@example.com",
    };
    const futureExp = Math.floor(Date.now() / 1000) + 3600;

    // Authorized control caller (primary owner)
    const goodJwt = await signJwt({
      aud: ["aud-simple-mercury"],
      email: "Owner@Example.com",
      exp: futureExp,
    });
    const okRes = await authorizeRequest(
      new Request("https://budget.example.com/api/dashboard", {
        headers: { "Cf-Access-Jwt-Assertion": goodJwt },
      }),
      env,
    );
    expect(okRes.ok).toBe(true);
    const noOwner = await authorizeRequest(
      new Request("https://budget.example.com", {
        headers: { "Cf-Access-Jwt-Assertion": goodJwt },
      }),
      { ...env, OWNER_EMAIL: "" },
    );
    expect(noOwner.ok).toBe(false);
    expect(okRes.mode).toBe("cloudflare_access");
    expect(okRes.email).toBe("owner@example.com");

    // Second allowed household email
    const partnerJwt = await signJwt({
      aud: ["aud-simple-mercury"],
      email: "partner@example.com",
      exp: futureExp,
    });
    const partnerRes = await authorizeRequest(
      new Request("https://budget.example.com/api/dashboard", {
        headers: { "Cf-Access-Jwt-Assertion": partnerJwt },
      }),
      env,
    );
    expect(partnerRes.ok).toBe(true);
    expect(partnerRes.email).toBe("partner@example.com");

    // Wrong email -> 403
    const wrongEmailJwt = await signJwt({
      aud: ["aud-simple-mercury"],
      email: "intruder@example.com",
      exp: futureExp,
    });
    const wrongEmailRes = await authorizeRequest(
      new Request("https://budget.example.com/api/dashboard", {
        headers: { "Cf-Access-Jwt-Assertion": wrongEmailJwt },
      }),
      env,
    );
    expect(wrongEmailRes.ok).toBe(false);
    expect(wrongEmailRes.status).toBe(403);

    // Wrong audience -> 403
    const wrongAudJwt = await signJwt({
      aud: ["aud-other-app"],
      email: "owner@example.com",
      exp: futureExp,
    });
    const wrongAudRes = await authorizeRequest(
      new Request("https://budget.example.com/api/dashboard", {
        headers: { "Cf-Access-Jwt-Assertion": wrongAudJwt },
      }),
      env,
    );
    expect(wrongAudRes.ok).toBe(false);
    expect(wrongAudRes.status).toBe(403);

    // Expired token -> 401
    const expiredJwt = await signJwt({
      aud: ["aud-simple-mercury"],
      email: "owner@example.com",
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const expiredRes = await authorizeRequest(
      new Request("https://budget.example.com/api/dashboard", {
        headers: { "Cf-Access-Jwt-Assertion": expiredJwt },
      }),
      env,
    );
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.status).toBe(401);

    // Tampered signature -> 401
    const tamperedJwt = await signJwt(
      {
        aud: ["aud-simple-mercury"],
        email: "owner@example.com",
        exp: futureExp,
      },
      true,
    );
    const tamperedRes = await authorizeRequest(
      new Request("https://budget.example.com/api/dashboard", {
        headers: { "Cf-Access-Jwt-Assertion": tamperedJwt },
      }),
      env,
    );
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.status).toBe(401);

    // Simulate a newly advertised key ID while the old keyset is still cached.
    const rotated = vi.fn(async () =>
      Response.json({ keys: [{ ...pubJwk, kid: "rotated", alg: "RS256" }] }),
    );
    vi.stubGlobal("fetch", rotated);
    const requestWithKid = async (id: string) => {
      const token = await signJwt(
        { aud: [env.ACCESS_AUD], email: "owner@example.com", exp: futureExp },
        false,
        id,
      );
      return authorizeRequest(
        new Request("https://budget.example.com/api/dashboard", {
          headers: { "Cf-Access-Jwt-Assertion": token },
        }),
        env,
      );
    };
    expect((await requestWithKid("rotated")).ok).toBe(true);
    expect((await requestWithKid("unknown")).ok).toBe(false);
    expect((await requestWithKid("another")).ok).toBe(false);
    expect(rotated).toHaveBeenCalledTimes(1);
  });
});

describe("prospective schedule anchors", () => {
  it("matches cadence stepping for past, current and future dates", () => {
    for (const cadence of ["daily", "weekly", "biweekly", "semimonthly", "monthly"] as const) {
      for (const anchor of ["2000-01-31", "2024-02-29", "2024-03-15", "2025-04-20"]) {
        for (const date of ["2024-02-29", "2024-03-01", "2024-03-15", "2024-03-16", "2024-03-31"]) {
          let due = anchor;
          while (due < date) due = nextRunDateIso(due, cadence, anchor);
          expect(firstRunOnOrAfter(anchor, cadence, anchor, date)).toBe(due);
        }
      }
    }
  });
});
