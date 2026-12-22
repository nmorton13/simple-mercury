import { describe, expect, it } from "vitest";
import { dueInMonth, leadingBlanks, localToday, nextDueDate, shiftMonth } from "../public/calendar.js";

describe("monthly due dates", () => {
  it("finds the next due date, counting today", () => {
    expect(nextDueDate(25, "2026-12-22")).toBe("2026-12-25");
    expect(nextDueDate(22, "2026-12-22")).toBe("2026-12-22");
    expect(nextDueDate(5, "2026-12-22")).toBe("2027-01-05");
  });

  it("uses the last day of shorter months", () => {
    expect(nextDueDate(31, "2027-02-10")).toBe("2027-02-28");
    expect(nextDueDate(31, "2028-02-10")).toBe("2028-02-29");
    expect(nextDueDate(30, "2027-01-31")).toBe("2027-02-28");
    expect(nextDueDate(31, "2027-02-28")).toBe("2027-02-28");
  });

  it("lists every goal due in a month in date order", () => {
    const goals = [
      { name: "Rent", due_day: 31 },
      { name: "Water", due_day: 5 },
      { name: "Groceries", due_day: null },
      { name: "Internet", due_day: 5 },
    ];
    expect(dueInMonth(goals, 2027, 4).map((d) => [d.day, d.goal.name])).toEqual([
      [5, "Internet"],
      [5, "Water"],
      [30, "Rent"],
    ]);
  });

  it("moves across years and lays out the first week", () => {
    expect(shiftMonth({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth({ year: 2027, month: 1 }, -1)).toEqual({ year: 2026, month: 12 });
    expect(leadingBlanks(2026, 12)).toBe(2); // Dec 1, 2026 is a Tuesday
  });

  it("uses the viewer's local date", () => {
    expect(localToday(new Date(2026, 11, 22, 23, 30))).toBe("2026-12-22");
  });
});
