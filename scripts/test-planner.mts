/** Repeating days, the next plan day and quarters (pure). Run: pnpm test:planner */
import assert from "node:assert/strict";
import { nextPlanDay, occurrences } from "../src/modules/today/draft-day";
import { quarterLabel, quarterOf, quarterRange, quarterWeek, shiftQuarter } from "../src/modules/today/quarter";

let n = 0;
const check = (name: string, a: unknown, b: unknown) => {
  assert.deepEqual(a, b, name);
  n++;
};
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// Friday 25 December 2026, 10:00
const now = new Date(2026, 11, 25, 10, 0);
const rule = { days: [0, 1, 2, 3, 4], startTime: "09:00", minutes: 90 };
const two = occurrences(rule, now);
check("two weeks of Sun–Thu is ten boxes", two.length, 10);
check("the first is Sunday", two[0].date, "2026-12-27");
check("they cross the year", two.at(-1)!.date, "2027-01-07");
check("their length", two[0].endAt.getTime() - two[0].startAt.getTime(), 90 * 60_000);
check("today counts while its time is ahead", occurrences({ ...rule, days: [5], startTime: "11:00" }, now)[0].date, "2026-12-25");
check("today is skipped once its time passed", occurrences({ ...rule, days: [5] }, now)[0].date, "2027-01-01");
// The clocks change on Friday 26 March 2027 in Israel; the box stays at 09:00 either way.
check("same clock time across a clock change", new Set(occurrences({ ...rule, days: [0, 1, 2, 3, 4, 5, 6] }, new Date(2027, 2, 20)).map((o) => o.startAt.getHours())).size, 1);

const days = [0, 1, 2, 3, 4, 5];
check("Thursday carries to Friday when Friday takes boxes", iso(nextPlanDay(new Date(2026, 11, 24), new Date(2026, 11, 24, 20), days)), "2026-12-25");
check("Friday carries over Saturday to Sunday", iso(nextPlanDay(new Date(2026, 11, 25), now, days)), "2026-12-27");
check("an old day carries to today", iso(nextPlanDay(new Date(2026, 11, 20), now, days)), "2026-12-25");

check("quarter of a date", quarterOf(now), "2026-Q4");
check("next quarter crosses the year", shiftQuarter("2026-Q4", 1), "2027-Q1");
check("previous quarter crosses the year", shiftQuarter("2027-Q1", -1), "2026-Q4");
check("label", quarterLabel("2026-Q4"), "Oct – Dec 2026");
check("week of the quarter", quarterWeek("2026-Q4", now), { week: 13, of: 14 });
check("no week outside it", quarterWeek("2027-Q1", now), null);
check("not a quarter", [quarterRange("2027-Q5"), quarterRange("x")], [null, null]);

console.log(`planner: ${n} checks passed`);
