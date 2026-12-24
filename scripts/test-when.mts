/** Sentence → schedule. Run: pnpm test:when */
import assert from "node:assert/strict";
import { daysLabel, describeWhen, parseWhen, startOf, typedKind } from "../src/modules/today/when";

// Tuesday 29 December 2026, 13:00.
const now = new Date(2026, 11, 29, 13, 0);
const at = (s: string) => {
  const w = parseWhen(s, now);
  const d = startOf(w, now);
  const p = (n: number) => String(n).padStart(2, "0");
  return [w.title, d ? `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` : null, w.minutes ?? null];
};
let n = 0;
const eq = (s: string, want: unknown[]) => { assert.deepEqual(at(s), want, s); n++; };

eq("Vendor call Tue 4pm for 45 min", ["Vendor call", "12-29 16:00", 45]);
eq("Vendor call Tue 9am", ["Vendor call", "01-05 09:00", null]); // today is Tuesday, 9 has passed
eq("Gym tomorrow 7-8am", ["Gym", "12-30 07:00", 60]);
eq("Lunch with Dana 12:30–13:30", ["Lunch with Dana", "12-30 12:30", 60]); // 12:30 passed
eq("Review deck from 2 to 3:30pm", ["Review deck", "12-29 14:00", 90]);
eq("Interview 11-1pm thursday", ["Interview", "12-31 11:00", 120]);
eq("call mom at 6", ["call mom", "12-29 18:00", null]);
eq("standup at 9 on sunday for 15m", ["standup", "01-03 09:00", 15]);
eq("Dentist 5 Jan 16:00", ["Dentist", "01-05 16:00", null]);
eq("Dentist on Jan 5th at 10:15 for an hour", ["Dentist", "01-05 10:15", 60]);
eq("Flight 2027-02-03 06:20", ["Flight", "02-03 06:20", null]);
eq("Write spec for 1h30", ["Write spec", null, 90]);
eq("Write spec for 1.5 hours tomorrow", ["Write spec", null, 90]);
eq("Read for half an hour tonight at 9", ["Read", "12-29 21:00", 30]);
eq("Lunch at noon tomorrow", ["Lunch", "12-30 12:00", null]);
// Numbers and words that aren't a time stay in the title.
eq("Review 3 PRs", ["Review 3 PRs", null, null]);
eq("Plan Q1 with 4-5 people", ["Plan Q1 with 4-5 people", null, null]);
eq("Monitor the sunset march", ["Monitor the sunset march", null, null]);
eq("Fix v2.10 for ES-12", ["Fix v2.10 for ES-12", null, null]);
eq("Look at the logs", ["Look at the logs", null, null]);
eq("פגישה עם דנה tomorrow 10:00", ["פגישה עם דנה", "12-30 10:00", null]);
eq("Buy sun cream", ["Buy sun cream", null, null]);
eq("Run sat 8am", ["Run", "01-02 08:00", null]);
eq("Bad time 27:80", ["Bad time 27:80", null, null]);

const rep = (s: string) => { const w = parseWhen(s, now); return [w.title, w.repeat, w.time ?? null, w.minutes ?? null]; };
const req = (s: string, want: unknown[]) => { assert.deepEqual(rep(s), want, s); n++; };
req("Deep work every Sun–Thu at 9 for 2h", ["Deep work", [0, 1, 2, 3, 4], 540, 120]);
req("Gym every mon, wed and fri 7am", ["Gym", [1, 3, 5], 420, null]);
req("Standup every weekday 9:30-9:45", ["Standup", [0, 1, 2, 3, 4], 570, 15]);
req("Journal daily at 21:00", ["Journal", [0, 1, 2, 3, 4, 5, 6], 1260, null]);
req("Weekly review every Thursday 4pm", ["Weekly review", [4], 960, null]);
req("Night shift every fri-sun 8pm", ["Night shift", [0, 5, 6], 1200, null]);

assert.equal(daysLabel([0, 1, 2, 3, 4]), "Sun–Thu");
assert.equal(daysLabel([1, 3]), "Mon, Wed");
assert.equal(describeWhen(parseWhen("Vendor call Tue 4pm for 45 min", now), now), "Tue 29 Dec · 16:00–16:45");
assert.equal(describeWhen(parseWhen("Deep work every Sun-Thu at 9 for 2h", now), now), "repeats Sun–Thu · 09:00–11:00");
assert.equal(describeWhen(parseWhen("Call mom", now), now), null);
assert.equal(typedKind("Deep work on the parser"), "deep");
assert.equal(typedKind("Vendor call"), "personal");
console.log(`when: ${n + 7} checks passed`);
