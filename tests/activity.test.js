import { describe, expect, it } from "vitest";
import { activityQuery, dateRange, isFiltered } from "../public/activity.js";

const none = { search: "", goal: "all", date: "all", direction: "all" };
const local = (y, m, d) => new Date(y, m, d).toISOString();

describe("activity filters", () => {
  it("covers whole local days, months and years", () => {
    const now = new Date(2027, 0, 15, 22, 30);
    expect(dateRange("this-month", now)).toEqual({ since: local(2027, 0, 1) });
    expect(dateRange("last-month", now)).toEqual({ since: local(2026, 11, 1), until: local(2027, 0, 1) });
    expect(dateRange("last-30", now)).toEqual({ since: local(2026, 11, 17) });
    expect(dateRange("this-year", now)).toEqual({ since: local(2027, 0, 1) });
    expect(dateRange("all", now)).toEqual({});
  });

  it("asks only for what was chosen", () => {
    expect(activityQuery(none).toString()).toBe("summary=1");
    expect(Object.fromEntries(activityQuery({ ...none, search: " shop ", goal: "g1", direction: "out" }))).toEqual({
      summary: "1",
      search: "shop",
      envelope_id: "g1",
      direction: "out",
    });
    expect(activityQuery({ ...none, goal: "needs-goal" }).get("needs_goal")).toBe("1");
    expect(activityQuery({ ...none, goal: "unassigned" }).get("account_role")).toBe("primary_checking");
  });

  it("knows when nothing is filtered", () => {
    expect(isFiltered({ ...none, search: "  " })).toBe(false);
    expect(isFiltered({ ...none, date: "last-month" })).toBe(true);
  });
});
