import type { DripCadence, DripScheduleRow } from "./types.ts";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function todayIsoDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function parseIsoDate(iso: string): Date {
  if (!ISO_DATE_RE.test(iso)) {
    throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${iso}`);
  }
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d));
}

export function formatIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysIso(iso: string, days: number): string {
  const dt = parseIsoDate(iso);
  dt.setUTCDate(dt.getUTCDate() + days);
  return formatIsoDate(dt);
}

function daysInMonthUtc(year: number, monthIndex0: number): number {
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
}

export function addMonthsClampedIso(iso: string, months: number, anchorDay: number): string {
  const dt = parseIsoDate(iso);
  const totalMonths = dt.getUTCFullYear() * 12 + dt.getUTCMonth() + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const clampedDay = Math.min(anchorDay, daysInMonthUtc(targetYear, targetMonth));
  return formatIsoDate(new Date(Date.UTC(targetYear, targetMonth, clampedDay)));
}

/**
 * Advances a scheduled run date by one cadence step.
 * - daily: +1 day
 * - weekly: +7 days
 * - biweekly: +14 days
 * - semimonthly: alternates between the 1st and 15th of each month
 * - monthly: +1 month clamped to the anchor day (e.g. Jan 31 -> Feb 28 -> Mar 31)
 */
export function nextRunDateIso(
  currentRunDate: string,
  cadence: DripCadence,
  anchorDate: string,
): string {
  if (cadence === "daily") return addDaysIso(currentRunDate, 1);
  if (cadence === "weekly") return addDaysIso(currentRunDate, 7);
  if (cadence === "biweekly") return addDaysIso(currentRunDate, 14);
  if (cadence === "semimonthly") {
    const dt = parseIsoDate(currentRunDate);
    const y = dt.getUTCFullYear();
    const m = dt.getUTCMonth();
    const day = dt.getUTCDate();
    if (day < 15) {
      return formatIsoDate(new Date(Date.UTC(y, m, 15)));
    }
    return formatIsoDate(new Date(Date.UTC(y, m + 1, 1)));
  }
  const anchorDay = parseIsoDate(anchorDate).getUTCDate();
  return addMonthsClampedIso(currentRunDate, 1, anchorDay);
}

/** Find the first due date on or after today without replaying prior periods. */
export function firstRunOnOrAfter(
  next: string,
  cadence: DripCadence,
  anchor: string,
  today: string,
): string {
  if (next >= today) return next;
  if (cadence === "daily") return today;
  if (cadence === "weekly" || cadence === "biweekly") {
    const period = cadence === "weekly" ? 7 : 14;
    const elapsed = (parseIsoDate(today).getTime() - parseIsoDate(next).getTime()) / 86_400_000;
    return addDaysIso(next, Math.ceil(elapsed / period) * period);
  }
  if (cadence === "semimonthly") return nextRunDateIso(addDaysIso(today, -1), cadence, anchor);
  const day = parseIsoDate(anchor).getUTCDate();
  const thisMonth = addMonthsClampedIso(today, 0, day);
  return thisMonth >= today ? thisMonth : addMonthsClampedIso(today, 1, day);
}

/**
 * Counts how many scheduled run dates fall in [fromDate, targetDate] inclusive.
 * Always returns at least 1 if fromDate <= targetDate; returns 1 if already past targetDate
 * so any remaining shortfall is requested cleanly on the current run.
 */
export function countRemainingPeriods(
  fromDate: string,
  targetDate: string,
  cadence: DripCadence,
  anchorDate: string,
): number {
  if (fromDate > targetDate) return 1;
  let count = 0;
  let cursor = fromDate;
  const maxIterations = 3650; // 10 years of daily steps safety bound
  while (cursor <= targetDate && count < maxIterations) {
    count += 1;
    cursor = nextRunDateIso(cursor, cadence, anchorDate);
  }
  return Math.max(1, count);
}

export function computeDripAmountCents(
  schedule: Pick<
    DripScheduleRow,
    | "mode"
    | "cadence"
    | "amount_cents"
    | "target_cents"
    | "target_date"
    | "anchor_date"
    | "stop_at_target"
  >,
  currentEnvelopeBalanceCents: number,
  runDate: string,
): { amountCents: number; remainingPeriods: number | null } {
  if (schedule.mode === "target_date") {
    const target = schedule.target_cents ?? 0;
    const remaining = target - currentEnvelopeBalanceCents;
    if (remaining <= 0) {
      return { amountCents: 0, remainingPeriods: 0 };
    }
    const targetDate = schedule.target_date ?? runDate;
    const periods = countRemainingPeriods(
      runDate,
      targetDate,
      schedule.cadence,
      schedule.anchor_date,
    );
    return {
      amountCents: Math.ceil(remaining / periods),
      remainingPeriods: periods,
    };
  }

  const fixed = schedule.amount_cents ?? 0;
  if (fixed <= 0) return { amountCents: 0, remainingPeriods: null };

  if (schedule.stop_at_target === 1 && schedule.target_cents !== null) {
    const remaining = schedule.target_cents - currentEnvelopeBalanceCents;
    if (remaining <= 0) return { amountCents: 0, remainingPeriods: 0 };
    return {
      amountCents: Math.min(fixed, remaining),
      remainingPeriods: Math.ceil(remaining / fixed),
    };
  }

  return { amountCents: fixed, remainingPeriods: null };
}

const CADENCE_LABELS: Record<DripCadence, string> = {
  daily: "day",
  weekly: "week",
  biweekly: "2 weeks",
  semimonthly: "half-month",
  monthly: "month",
};

export function formatCentsUsd(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${(abs / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function summarizeSchedule(
  schedule: DripScheduleRow,
  currentEnvelopeBalanceCents: number,
  asOfDate: string,
): { next_drip_cents: number; remaining_periods: number | null; summary: string } {
  const refDate = schedule.next_run_date > asOfDate ? schedule.next_run_date : asOfDate;
  const { amountCents, remainingPeriods } = computeDripAmountCents(
    schedule,
    currentEnvelopeBalanceCents,
    refDate,
  );
  const unit = CADENCE_LABELS[schedule.cadence];

  if (schedule.active !== 1) {
    return {
      next_drip_cents: amountCents,
      remaining_periods: remainingPeriods,
      summary: `Paused (${formatCentsUsd(amountCents)}/${unit})`,
    };
  }
  if (amountCents === 0 && schedule.target_cents !== null) {
    return {
      next_drip_cents: 0,
      remaining_periods: 0,
      summary: `Target reached (${formatCentsUsd(schedule.target_cents)})`,
    };
  }
  if (schedule.mode === "target_date" && schedule.target_cents !== null && schedule.target_date) {
    return {
      next_drip_cents: amountCents,
      remaining_periods: remainingPeriods,
      summary: `${formatCentsUsd(amountCents)}/${unit} toward ${formatCentsUsd(schedule.target_cents)} by ${schedule.target_date}`,
    };
  }
  return {
    next_drip_cents: amountCents,
    remaining_periods: remainingPeriods,
    summary: `${formatCentsUsd(amountCents)} every ${unit}`,
  };
}
