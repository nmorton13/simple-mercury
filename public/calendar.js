// Pure date logic for monthly due dates. Months are 1-12; dates are local YYYY-MM-DD strings.
const pad = (n) => String(n).padStart(2, "0");

export function toIso(year, month, day) {
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** The viewer's own date. The server's "today" is UTC, which is already tomorrow on US evenings. */
export function localToday(now = new Date()) {
  return toIso(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function shiftMonth({ year, month }, by) {
  const index = year * 12 + (month - 1) + by;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

/** The 31st falls on the last day of shorter months. */
export function dueDayIn(year, month, dueDay) {
  return Math.min(dueDay, daysInMonth(year, month));
}

/** The next due date, counting today. */
export function nextDueDate(dueDay, today) {
  const [year, month] = today.split("-").map(Number);
  const thisMonth = toIso(year, month, dueDayIn(year, month, dueDay));
  if (thisMonth >= today) return thisMonth;
  const next = shiftMonth({ year, month }, 1);
  return toIso(next.year, next.month, dueDayIn(next.year, next.month, dueDay));
}

/** Everything due in a month, in date order: [{ day, goal }]. */
export function dueInMonth(goals, year, month) {
  return goals
    .filter((goal) => goal.due_day)
    .map((goal) => ({ day: dueDayIn(year, month, goal.due_day), goal }))
    .sort((a, b) => a.day - b.day || a.goal.name.localeCompare(b.goal.name));
}

/** How many blank cells come before the 1st in a Sunday-first grid. */
export function leadingBlanks(year, month) {
  return new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
}
