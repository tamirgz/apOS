import { projectIn, readSuggestions, splitDump, type DumpProject } from "../src/modules/inbox/split";

let failed = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
}

const now = new Date(2026, 11, 25, 12, 0); // Friday
const P: DumpProject[] = [
  { id: "a", name: "Alpha", key: "AL" },
  { id: "b", name: "Alpha Site", key: "SITE" },
  { id: "c", name: "C++ tools", key: "ES" },
];
const one = (s: string) => splitDump(s, P, now)[0];

check("one row per line, bullets off", splitDump("- buy milk\n\n2) call Dan\n* [ ] pay rent\n[x] old\n---", P, now).map((r) => r.title), ["buy milk", "call Dan", "pay rent", "old"]);
check("day and time come out of the title", (({ title, day, time }) => ({ title, day, time }))(one("Call Dan tuesday 3pm")), { title: "Call Dan", day: "2026-12-29", time: 900 });
check("no day, no time", (({ day, time }) => ({ day, time }))(one("Write the report")), { day: null, time: null });
check("a time alone is its next time", [one("Standup 9:30"), one("Standup 13:00")].map((r) => [r.day, r.time]), [["2026-12-26", 570], ["2026-12-25", 780]]);
check("a length stays in the title", one("Vendor call tuesday 4pm for 45 min").title.includes("45 min"), true);
check("a repeat stays in the title", /every sun/i.test(one("Deep work every Sun at 9").title), true);
check("quick tokens still work", (({ title, day, priority, projectId }) => ({ title, day, priority, projectId }))(one("Fix login !h @tomorrow +ES")), { title: "Fix login", day: "2026-12-26", priority: "high", projectId: "c" });
check("longest project name wins", projectIn("update the alpha site copy", P), "b");
check("name with symbols", projectIn("ship C++ tools", P), "c");
check("a name inside a word doesn't count", projectIn("alphabet soup", P), null);
check("a key counts in capitals only", [projectIn("ES retro", P), projectIn("es retro", P)], ["c", null]);
check("unknown +KEY is no project", one("x thing +ZZ").projectId, null);
check("idea and note labels", splitDump("Idea: rent bikes\nWhat if we rent bikes\nnote: rate is 5%", P, now).map((r) => [r.kind, r.title]), [["idea", "rent bikes"], ["idea", "What if we rent bikes"], ["note", "rate is 5%"]]);
check("a task that starts with 'note'", one("Note the meter reading").kind, "task");
check("model answer", readSuggestions("1|task|2\n2 | idea | 0\n- 3|note|P1\n9|task|1\n4|car|1", 4, P), { 0: { kind: "task", projectId: "b" }, 1: { kind: "idea" }, 2: { kind: "note", projectId: "a" } });
check("junk answer", readSuggestions("Sure! Here you go", 3, P), {});

if (failed) process.exit(1);
console.log("all passed");
