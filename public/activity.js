// Turns the Activity filters into a /api/transactions query. Pure, so it can be tested.

/** Dates follow the viewer's own midnight, matching the dates shown in the list. */
export function dateRange(preset, now = new Date()) {
  const at = (month, day) => new Date(now.getFullYear(), month, day).toISOString();
  const month = now.getMonth();
  if (preset === "this-month") return { since: at(month, 1) };
  if (preset === "last-month") return { since: at(month - 1, 1), until: at(month, 1) };
  if (preset === "last-30") return { since: at(month, now.getDate() - 29) };
  if (preset === "this-year") return { since: at(0, 1) };
  return {};
}

export function isFiltered({ search, goal, date, direction }) {
  return Boolean(search.trim()) || [goal, date, direction].some((v) => v !== "all");
}

export function activityQuery(filters, now = new Date()) {
  const params = new URLSearchParams({ summary: "1" });
  const search = filters.search.trim();
  if (search) params.set("search", search);
  if (filters.goal === "needs-goal") params.set("needs_goal", "1");
  else if (filters.goal === "unassigned") {
    params.set("envelope_id", "unassigned");
    params.set("account_role", "primary_checking");
  } else if (filters.goal !== "all") params.set("envelope_id", filters.goal);
  for (const [key, value] of Object.entries(dateRange(filters.date, now))) params.set(key, value);
  if (filters.direction !== "all") params.set("direction", filters.direction);
  return params;
}
